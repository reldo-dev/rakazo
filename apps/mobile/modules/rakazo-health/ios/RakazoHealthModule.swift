import ExpoModulesCore
import Foundation
import HealthKit
import UIKit

private final class HealthInactiveException: Exception {
  override var reason: String { "Rakazo must be open to ask for Health access" }
}

private final class HealthLockedException: Exception {
  override var reason: String { "Health data is unavailable while the phone is locked" }
}

private final class HealthReadException: Exception {
  override var reason: String { "Health could not read this data" }
}

public final class RakazoHealthModule: Module {
  private var store: HKHealthStore { HealthSync.shared.store }
  private var sync: HealthSync { HealthSync.shared }

  public func definition() -> ModuleDefinition {
    Name("RakazoHealth")

    Function("isAvailable") { () -> Bool in
      HKHealthStore.isHealthDataAvailable()
    }

    AsyncFunction("protectedDataAvailable") { () -> Bool in
      UIApplication.shared.isProtectedDataAvailable
    }.runOnQueue(.main)

    AsyncFunction("requestAccess") { (promise: Promise) in
      guard UIApplication.shared.applicationState == .active else {
        promise.reject(HealthInactiveException())
        return
      }
      self.store.requestAuthorization(toShare: [], read: healthReadTypes) { success, error in
        if let error {
          self.reject(promise, error)
        } else {
          promise.resolve(success)
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("accessRequested") { (promise: Promise) in
      self.store.getRequestStatusForAuthorization(toShare: [], read: healthReadTypes) { status, error in
        if let error {
          self.reject(promise, error)
        } else {
          promise.resolve(status == .unnecessary)
        }
      }
    }

    AsyncFunction("snapshot") { (metrics: [String], from: String, through: String) async throws -> [String: Any] in
      do {
        return try await HealthSnapshotReader(store: self.store).snapshot(
          metrics: metrics, from: from, through: through)
      } catch HealthReadError.locked {
        throw HealthLockedException()
      } catch is HealthReadError {
        throw HealthReadException()
      }
    }

    AsyncFunction("earliestReadable") { (metrics: [String]) async throws -> [String: String] in
      try await HealthSnapshotReader(store: self.store).earliestReadable(metrics: metrics)
    }

    AsyncFunction("syncState") { () -> [String: Any] in
      self.sync.exported()
    }

    AsyncFunction("commitSync") { (metrics: [String], from: String, through: String, full: Bool) in
      self.sync.commit(metrics: metrics, from: from, through: through, full: full)
    }

    AsyncFunction("forgetSynced") { (generation: Int) in
      self.sync.forget(generation: generation)
    }

    AsyncFunction("markSyncOwed") {
      self.sync.markOwed()
    }

    AsyncFunction("stopSync") {
      self.sync.markStopped()
    }

    AsyncFunction("configureSync") { (base: String, headers: [String: String], deviceToken: String, resume: Bool) in
      self.sync.configure(base: base, headers: headers, deviceToken: deviceToken, resume: resume)
    }.runOnQueue(.main)

    AsyncFunction("clearSync") {
      self.sync.clear()
    }.runOnQueue(.main)
  }

  private func reject(_ promise: Promise, _ error: Error?) {
    if let error = error as? HKError, error.code == .errorDatabaseInaccessible {
      promise.reject(HealthLockedException())
    } else {
      promise.reject(error ?? HealthReadException())
    }
  }
}
