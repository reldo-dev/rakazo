import ExpoModulesCore
import Foundation
import HealthKit
import Security
import UIKit

/// Created at application launch, before the JavaScript bridge exists: HealthKit delivers
/// background updates only to observers registered while the app launches.
public class RakazoHealthSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    HealthSync.shared.start()
    return true
  }
}

/// The local days of one metric the server holds from this phone, as one unbroken stretch.
struct Coverage: Codable {
  var from: String
  var through: String
  /// When a whole 92-day window was last uploaded, which also clears older edits and deletions.
  var fullAt: Date?
}

struct SyncState: Codable {
  var coverage: [String: Coverage] = [:]
  /// A sync could not run (locked, offline, signed out): the next chance runs one.
  var owed = false
  /// The server refused an upload because this phone no longer shares Health.
  var stopped = false
  var syncedAt: Date?
  /// The server's count of deletions of the stored copy when the coverage was committed. Another
  /// count means the server no longer holds what this phone uploaded.
  var generation: Int?
}

private struct Credentials: Codable {
  let base: String
  let headers: [String: String]
  let deviceToken: String
}

/// Days are labels here, so their arithmetic runs in UTC where every day is 24 hours.
private let labels: DateFormatter = {
  let formatter = DateFormatter()
  formatter.calendar = Calendar(identifier: .gregorian)
  formatter.locale = Locale(identifier: "en_US_POSIX")
  formatter.timeZone = TimeZone(identifier: "UTC")
  formatter.dateFormat = "yyyy-MM-dd"
  return formatter
}()

func shiftDay(_ date: String, _ days: Int) -> String? {
  guard let day = labels.date(from: date) else { return nil }
  return labels.string(from: day.addingTimeInterval(Double(days) * 86_400))
}

/// Adds an accepted upload to a metric's stretch. A stretch that does not touch the old one
/// replaces it only when newer, so the stored coverage never has a gap.
func merged(_ old: Coverage?, from: String, through: String, full: Bool, at now: Date) -> Coverage {
  let fullAt = full ? now : nil
  guard let old, let before = shiftDay(old.from, -1), let after = shiftDay(old.through, 1),
    from <= after, through >= before
  else {
    if let old, through < old.through { return old }
    return Coverage(from: from, through: through, fullAt: fullAt)
  }
  return Coverage(
    from: min(from, old.from), through: max(through, old.through), fullAt: fullAt ?? old.fullAt)
}

/// Owns what has been synced, for the app's own sync and for background delivery alike, and
/// uploads from the background when HealthKit wakes the app.
final class HealthSync: NSObject, URLSessionTaskDelegate {
  static let shared = HealthSync()
  let store = HKHealthStore()
  /// Every change to the saved state is read, changed and written on this queue.
  private let queue = DispatchQueue(label: "rakazo.health.sync")
  private lazy var session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
  /// Read and written on `queue`: HealthKit answers on its own queue and the app asks on another.
  private var backgroundDelivery = false
  // Main queue only.
  private var observers: [HKObserverQuery] = []
  private var waiting: [() -> Void] = []
  private var running = false
  private var again = false
  private var task: UIBackgroundTaskIdentifier = .invalid
  private var work: Task<Void, Never>?
  /// Moves on when a sync ends, so a sync that ran out of time cannot end the next one.
  private var generation = 0

  override init() {
    super.init()
    NotificationCenter.default.addObserver(
      self, selector: #selector(unlocked),
      name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
  }

  private static let keychain: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "rakazo.health",
    kSecAttrAccount as String: "sync",
  ]

  private var stateURL: URL? {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
      .appendingPathComponent("rakazo-health-sync.json")
  }

  /// Nil while the file exists but cannot be read, before the first unlock after a restart, so
  /// nothing is written over what was synced.
  private func read() -> SyncState? {
    guard let url = stateURL else { return nil }
    guard FileManager.default.fileExists(atPath: url.path) else { return SyncState() }
    guard let data = try? Data(contentsOf: url) else { return nil }
    return (try? JSONDecoder().decode(SyncState.self, from: data)) ?? SyncState()
  }

  /// Only `configure` creates the file: a sync that ends after sharing was turned off must not
  /// turn it back on.
  private func update(creating: Bool = false, _ change: (inout SyncState) -> Void) {
    queue.sync {
      guard creating || enabled, var state = read(), let url = stateURL else { return }
      change(&state)
      guard let data = try? JSONEncoder().encode(state) else { return }
      try? FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      // Background delivery wakes a locked phone, which can still read this after the first unlock.
      try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      // A restored backup is another phone, whose pairing and keychain start empty.
      var file = url
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? file.setResourceValues(values)
    }
  }

  private func removeState() {
    queue.sync {
      if let url = stateURL { try? FileManager.default.removeItem(at: url) }
    }
  }

  private func credentials() -> Credentials? {
    var query = Self.keychain
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    query[kSecReturnData as String] = true
    var result: AnyObject?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
      let data = result as? Data
    else { return nil }
    return try? JSONDecoder().decode(Credentials.self, from: data)
  }

  /// Sync is on while the state file exists; checking it needs no unlock.
  private var enabled: Bool {
    stateURL.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
  }

  // MARK: Called by the app

  /// Saves the server and session to upload with. A different pairing starts over; `resume`
  /// is the user turning sharing on again after the server refused an upload.
  func configure(base: String, headers: [String: String], deviceToken: String, resume: Bool) {
    let previous = credentials()?.deviceToken
    SecItemDelete(Self.keychain as CFDictionary)
    if let data = try? JSONEncoder().encode(
      Credentials(base: base, headers: headers, deviceToken: deviceToken))
    {
      var item = Self.keychain
      item[kSecValueData as String] = data
      item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      SecItemAdd(item as CFDictionary, nil)
    }
    if previous != deviceToken { removeState() }
    update(creating: true) { state in
      if resume { state.stopped = false }
    }
    start()
  }

  func clear() {
    SecItemDelete(Self.keychain as CFDictionary)
    removeState()
    for observer in observers { store.stop(observer) }
    observers = []
    queue.sync { backgroundDelivery = false }
    store.disableAllBackgroundDelivery { _, _ in }
  }

  func commit(metrics: [String], from: String, through: String, full: Bool) {
    let now = Date()
    update { state in
      for metric in metrics {
        state.coverage[metric] = merged(
          state.coverage[metric], from: from, through: through, full: full, at: now)
      }
      state.owed = false
      state.syncedAt = now
    }
  }

  /// The server copy was deleted, here or from the web or another phone: nothing committed is
  /// on the server any more, and what is uploaded from now on counts under `server`.
  func forget(generation server: Int) {
    update { state in
      state.coverage = [:]
      state.syncedAt = nil
      state.generation = server
    }
  }

  func markOwed() { update { $0.owed = true } }
  func markStopped() { update { $0.stopped = true } }

  func exported() -> [String: Any] {
    let (saved, background) = queue.sync { (read(), backgroundDelivery) }
    let state = saved ?? SyncState()
    let instants = ISO8601DateFormatter()
    var coverage: [String: Any] = [:]
    for (metric, stretch) in state.coverage {
      var row: [String: Any] = ["from": stretch.from, "through": stretch.through]
      if let fullAt = stretch.fullAt { row["fullAt"] = instants.string(from: fullAt) }
      coverage[metric] = row
    }
    var result: [String: Any] = [
      "configured": enabled && credentials() != nil,
      "coverage": coverage,
      "owed": state.owed,
      "stopped": state.stopped,
      "background": background,
    ]
    if let syncedAt = state.syncedAt { result["syncedAt"] = instants.string(from: syncedAt) }
    if let generation = state.generation { result["generation"] = generation }
    return result
  }

  // MARK: Background delivery

  /// Registers an observer per Health type while sync is on. Runs on the main queue.
  func start() {
    guard enabled, observers.isEmpty, HKHealthStore.isHealthDataAvailable() else { return }
    for type in Set(healthMetricTypes.values) {
      let observer = HKObserverQuery(sampleType: type, predicate: nil) { _, completion, error in
        // HealthKit stops waking an app that leaves a completion uncalled.
        if error != nil { completion() } else { self.wake(completion) }
      }
      observers.append(observer)
      store.execute(observer)
      store.enableBackgroundDelivery(for: type, frequency: .hourly) { success, _ in
        if success { self.queue.async { self.backgroundDelivery = true } }
      }
    }
  }

  @objc private func unlocked() {
    if queue.sync(execute: { read()?.owed }) == true { wake(nil) }
  }

  /// One sync answers a burst of wakes; a wake during a sync runs one more after it.
  private func wake(_ completion: (() -> Void)?) {
    DispatchQueue.main.async {
      if let completion { self.waiting.append(completion) }
      if self.running {
        self.again = true
        return
      }
      self.running = true
      self.task = UIApplication.shared.beginBackgroundTask(withName: "Health sync") {
        self.work?.cancel()
        self.finish()
      }
      // Each type wakes the app on its own, so wait for the rest of the burst.
      DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.run() }
    }
  }

  private func run() {
    guard running else { return }
    let current = generation
    work = Task {
      await self.backgroundSync()
      DispatchQueue.main.async {
        guard current == self.generation else { return }
        if self.again {
          self.again = false
          self.release()
          self.run()
        } else {
          self.finish()
        }
      }
    }
  }

  private func release() {
    let completions = waiting
    waiting = []
    for completion in completions { completion() }
  }

  private func finish() {
    guard running else { return }
    running = false
    again = false
    generation += 1
    work = nil
    release()
    if task != .invalid {
      UIApplication.shared.endBackgroundTask(task)
      task = .invalid
    }
  }

  /// Uploads each metric from a week before what the server has through today. Only the app
  /// starts a metric, backfills or recomputes a whole window; a phone away longer than that
  /// leaves the sync owed to the app.
  private func backgroundSync() async {
    let (active, unlocked) = await MainActor.run {
      (UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable)
    }
    // The open app syncs on its own, and answers live reads meanwhile.
    if active { return }
    guard let state = queue.sync(execute: { read() }), !state.stopped,
      let credentials = credentials()
    else { return }
    guard unlocked else { return markOwed() }
    let reader = HealthSnapshotReader(store: store)
    let today = reader.localDate(Date())
    guard let oldest = shiftDay(today, -91) else { return }
    var owed = state.coverage.isEmpty
    var groups: [String: [String]] = [:]
    for (metric, stretch) in state.coverage {
      guard let lookback = shiftDay(stretch.through, -7), lookback >= oldest else {
        owed = true
        continue
      }
      groups[min(max(lookback, stretch.from), today), default: []].append(metric)
    }
    for (from, metrics) in groups.sorted(by: { $0.key > $1.key }) {
      if Task.isCancelled {
        owed = true
        break
      }
      guard let snapshot = try? await reader.snapshot(metrics: metrics, from: from, through: today)
      else {
        owed = true
        break
      }
      guard let answer = await upload(snapshot, credentials) else {
        owed = true
        continue
      }
      guard answer.accepted else { return markStopped() }
      // Deleted from the web or another phone since this phone last synced: only this upload is
      // on the server now, and the app uploads the history again.
      if let server = answer.generation, server != queue.sync(execute: { read()?.generation }) {
        forget(generation: server)
        owed = true
      }
      commit(metrics: metrics, from: from, through: today, full: false)
    }
    if owed { markOwed() }
  }

  /// Whether the server accepted the snapshot and its count of deletions, or nil when it did
  /// not answer (offline, a stale session, a server fault). Values and credentials are never logged.
  private func upload(
    _ snapshot: [String: Any], _ credentials: Credentials
  ) async -> (accepted: Bool, generation: Int?)? {
    let base = credentials.base.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard let url = URL(string: base + "/rpc/healthData/sync"),
      let body = try? JSONSerialization.data(withJSONObject: [
        "json": ["deviceToken": credentials.deviceToken, "snapshot": snapshot]
      ])
    else { return nil }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.timeoutInterval = 20
    for (name, value) in credentials.headers { request.setValue(value, forHTTPHeaderField: name) }
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("rakazo://", forHTTPHeaderField: "Origin")
    request.httpBody = body
    guard let (data, response) = try? await session.data(for: request),
      (response as? HTTPURLResponse)?.statusCode == 200,
      let output = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let answer = output["json"] as? [String: Any], let accepted = answer["accepted"] as? Bool
    else { return nil }
    return (accepted, answer["generation"] as? Int)
  }

  /// The session's headers never follow a redirect to another origin.
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
