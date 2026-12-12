import Foundation
import HealthKit

enum HealthReadError: Error {
  case locked
  case invalidWindow
}

/// A quantity Health aggregates per day. `scale` turns Health's unit into the contract's
/// (Health stores percentages as fractions).
private struct QuantityMetric {
  let type: HKQuantityType
  let unit: HKUnit
  var scale = 1.0
  var cumulative = false
}

private let perMinute = HKUnit.count().unitDivided(by: .minute())
private let kilograms = HKUnit.gramUnit(with: .kilo)

/// Each HEALTH_METRICS key of the contract that Health keeps as a quantity.
private let quantityMetrics: [String: QuantityMetric] = [
  "steps": QuantityMetric(type: HKQuantityType(.stepCount), unit: .count(), cumulative: true),
  "walking_running_distance": QuantityMetric(
    type: HKQuantityType(.distanceWalkingRunning), unit: .meterUnit(with: .kilo), cumulative: true),
  "active_energy": QuantityMetric(
    type: HKQuantityType(.activeEnergyBurned), unit: .kilocalorie(), cumulative: true),
  "basal_energy": QuantityMetric(
    type: HKQuantityType(.basalEnergyBurned), unit: .kilocalorie(), cumulative: true),
  "heart_rate": QuantityMetric(type: HKQuantityType(.heartRate), unit: perMinute),
  "resting_heart_rate": QuantityMetric(type: HKQuantityType(.restingHeartRate), unit: perMinute),
  "heart_rate_variability": QuantityMetric(
    type: HKQuantityType(.heartRateVariabilitySDNN), unit: .secondUnit(with: .milli)),
  "respiratory_rate": QuantityMetric(type: HKQuantityType(.respiratoryRate), unit: perMinute),
  "oxygen_saturation": QuantityMetric(
    type: HKQuantityType(.oxygenSaturation), unit: .percent(), scale: 100),
  "vo2_max": QuantityMetric(type: HKQuantityType(.vo2Max), unit: HKUnit(from: "ml/kg*min")),
  "body_mass": QuantityMetric(type: HKQuantityType(.bodyMass), unit: kilograms),
  "body_fat_percentage": QuantityMetric(
    type: HKQuantityType(.bodyFatPercentage), unit: .percent(), scale: 100),
  "lean_body_mass": QuantityMetric(type: HKQuantityType(.leanBodyMass), unit: kilograms),
]

/// Distances a workout may carry, in the order they are looked for.
private let workoutDistances: [HKQuantityType] = [
  HKQuantityType(.distanceWalkingRunning),
  HKQuantityType(.distanceCycling),
  HKQuantityType(.distanceSwimming),
  HKQuantityType(.distanceWheelchair),
  HKQuantityType(.distanceDownhillSnowSports),
]

/// The Health type behind each metric, for authorization, observers and limited-history dates.
let healthMetricTypes: [String: HKSampleType] = quantityMetrics.mapValues { $0.type as HKSampleType }.merging([
  "sleep": HKCategoryType(.sleepAnalysis),
  "workouts": HKObjectType.workoutType(),
]) { current, _ in current }

/// Read only: the module never asks to write anything to Health.
let healthReadTypes: Set<HKObjectType> = Set(healthMetricTypes.values).union([
  HKQuantityType(.distanceCycling),
  HKQuantityType(.distanceSwimming),
])

private let maxSources = 10
private let maxNameLength = 100
private let maxWorkouts = 500
private let maxSleepSamples = 20_000
private let maxMinutes = 24.0 * 60
/// A night that ended on `from` started the evening before.
private let sleepLead: TimeInterval = 18 * 3600

/// Reads Health into the contract's HealthSnapshot for local days `from` through `through`.
struct HealthSnapshotReader {
  let store: HKHealthStore
  private let calendar: Calendar
  private let days: DateFormatter
  private let instants: ISO8601DateFormatter

  init(store: HKHealthStore) {
    self.store = store
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    self.calendar = calendar
    days = DateFormatter()
    days.calendar = calendar
    days.locale = Locale(identifier: "en_US_POSIX")
    days.timeZone = .current
    days.dateFormat = "yyyy-MM-dd"
    instants = ISO8601DateFormatter()
    instants.timeZone = .current
    instants.formatOptions = [.withInternetDateTime]
  }

  /// The local date of `instant` in the phone's zone.
  func localDate(_ instant: Date) -> String { days.string(from: instant) }

  /// The first instant of local day `date`, which is not midnight where a zone skips it.
  func startOfDay(_ date: String) -> Date? {
    let parts = date.split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3,
      let day = calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    else { return nil }
    return calendar.startOfDay(for: day)
  }

  func addDays(_ date: String, _ count: Int) -> String? {
    guard let start = startOfDay(date), let moved = calendar.date(byAdding: .day, value: count, to: start)
    else { return nil }
    return localDate(moved)
  }

  func snapshot(metrics: [String], from: String, through: String) async throws -> [String: Any] {
    guard let start = startOfDay(from), let last = startOfDay(through),
      let end = calendar.date(byAdding: .day, value: 1, to: last), start < end
    else { throw HealthReadError.invalidWindow }
    let readAt = Date()
    var series: [String: Any] = [:]
    do {
      for metric in Set(metrics) {
        if metric == "sleep" {
          series[metric] = try await sleep(start: start, end: end)
        } else if metric == "workouts" {
          series[metric] = try await workouts(start: start, end: end)
        } else if let quantity = quantityMetrics[metric] {
          series[metric] = try await statistics(quantity, start: start, end: end)
        }
      }
    } catch let error as HKError where error.code == .errorDatabaseInaccessible {
      throw HealthReadError.locked
    }
    return [
      "from": from,
      "through": through,
      "readAt": instants.string(from: readAt),
      "timeZone": TimeZone.current.identifier,
      "metrics": series,
    ]
  }

  /// The first local day of each metric whose history the user limited, as Health reports it
  /// (iOS 27 and later). A day that starts before the limit is partial, so it is left out.
  func earliestReadable(metrics: [String]) async throws -> [String: String] {
    guard #available(iOS 27.0, *) else { return [:] }
    let types = metrics.compactMap { metric in healthMetricTypes[metric].map { (metric, $0) } }
    let dates = try await store.earliestAuthorizedSampleDate(for: Set(types.map { $0.1 }))
    var result: [String: String] = [:]
    for (metric, type) in types {
      guard let earliest = dates[type] else { continue }
      let day = calendar.startOfDay(for: earliest)
      let first = day == earliest ? day : calendar.date(byAdding: .day, value: 1, to: day) ?? day
      result[metric] = localDate(first)
    }
    return result
  }

  private func statistics(_ metric: QuantityMetric, start: Date, end: Date) async throws -> [String: Any] {
    // Every sample overlapping the window: Health counts the part of one that started the
    // evening before on the first day, as the Health app does.
    let window = HKQuery.predicateForSamples(withStart: start, end: end, options: [])
    let predicate = HKSamplePredicate.quantitySample(type: metric.type, predicate: window)
    // Health merges overlapping sources into each day's values, as the Health app shows them.
    let collection = try await HKStatisticsCollectionQueryDescriptor(
      predicate: predicate,
      options: metric.cumulative
        ? .cumulativeSum
        : [.discreteAverage, .discreteMin, .discreteMax, .mostRecent],
      anchorDate: start,
      intervalComponents: DateComponents(day: 1)
    ).result(for: store)
    let value = { (quantity: HKQuantity) in quantity.doubleValue(for: metric.unit) * metric.scale }
    // Health splits a sample across the days it spans, so one crossing the window's first or
    // last midnight adds a day outside it.
    let inWindow = collection.statistics().filter { $0.startDate >= start && $0.startDate < end }
    let days = inWindow.compactMap { day -> [String: Any]? in
      let date = localDate(day.startDate)
      if metric.cumulative {
        guard let sum = day.sumQuantity() else { return nil }
        return ["date": date, "total": max(0, value(sum))]
      }
      guard let average = day.averageQuantity(), let min = day.minimumQuantity(),
        let max = day.maximumQuantity(), let last = day.mostRecentQuantity()
      else { return nil }
      return [
        "date": date, "average": value(average), "min": value(min), "max": value(max),
        "last": value(last),
      ]
    }
    let sources = try await HKSourceQueryDescriptor(predicate: predicate).result(for: store)
    return try await withMeta(["days": days], names: sources.map(\.name), type: metric.type)
  }

  private func sleep(start: Date, end: Date) async throws -> [String: Any] {
    let window = HKQuery.predicateForSamples(withStart: start - sleepLead, end: end, options: [])
    // Newest first, so a window over the cap keeps its latest nights.
    let samples = try await HKSampleQueryDescriptor(
      predicates: [.categorySample(type: HKCategoryType(.sleepAnalysis), predicate: window)],
      sortDescriptors: [SortDescriptor(\.startDate, order: .reverse)],
      limit: maxSleepSamples
    ).result(for: store)
    let rows = samples.reversed().compactMap { sample -> [String: Any]? in
      guard let value = sleepValue(sample.value) else { return nil }
      let source = sample.sourceRevision.source
      return [
        "start": instants.string(from: sample.startDate),
        "end": instants.string(from: sample.endDate),
        "value": value,
        "source": clipped(source.name, maxNameLength),
        "sourceId": clipped(
          [source.bundleIdentifier, source.name].first { !$0.isEmpty } ?? "unknown", 255),
      ]
    }
    return try await withMeta(
      ["samples": rows], names: samples.map { $0.sourceRevision.source.name },
      type: HKCategoryType(.sleepAnalysis))
  }

  private func workouts(start: Date, end: Date) async throws -> [String: Any] {
    let window = HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate)
    // Newest first, so a window with more workouts than the limit keeps the recent ones.
    let workouts = try await HKSampleQueryDescriptor(
      predicates: [.workout(window)],
      sortDescriptors: [SortDescriptor(\.startDate, order: .reverse)],
      limit: maxWorkouts
    ).result(for: store)
    let rows = workouts.reversed().map { workout -> [String: Any] in
      var row: [String: Any] = [
        "id": workout.uuid.uuidString.lowercased(),
        "date": localDate(workout.startDate),
        "start": instants.string(from: workout.startDate),
        "end": instants.string(from: workout.endDate),
        "activity": workoutActivityNames[workout.workoutActivityType.rawValue] ?? "other",
        "durationMinutes": min(maxMinutes, workout.duration / 60),
        "source": clipped(workout.sourceRevision.source.name, maxNameLength),
      ]
      if let energy = workout.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity() {
        row["energyKcal"] = max(0, energy.doubleValue(for: .kilocalorie()))
      }
      if let distance = workoutDistances.lazy
        .compactMap({ workout.statistics(for: $0)?.sumQuantity() }).first
      {
        row["distanceKm"] = max(0, distance.doubleValue(for: .meterUnit(with: .kilo)))
      }
      if let heartRate = workout.statistics(for: HKQuantityType(.heartRate))?.averageQuantity() {
        row["averageHeartRate"] = heartRate.doubleValue(for: perMinute)
      }
      return row
    }
    return try await withMeta(
      ["workouts": rows], names: workouts.map { $0.sourceRevision.source.name },
      type: HKObjectType.workoutType())
  }

  /// Adds the series' source names and when Health's newest sample of the type was recorded.
  private func withMeta(_ series: [String: Any], names: [String], type: HKSampleType) async throws
    -> [String: Any]
  {
    var result = series
    result["sources"] = Array(Set(names.map { clipped($0, maxNameLength) }).sorted().prefix(maxSources))
    let newest = try await HKSampleQueryDescriptor(
      predicates: [.sample(type: type)],
      sortDescriptors: [SortDescriptor(\.endDate, order: .reverse)],
      limit: 1
    ).result(for: store)
    if let latest = newest.first?.endDate { result["latestSampleAt"] = instants.string(from: latest) }
    return result
  }
}

/// Cuts `text` to `limit` UTF-16 units, the length the contract counts, on a character boundary.
private func clipped(_ text: String, _ limit: Int) -> String {
  var result = text.prefix(limit)
  while result.utf16.count > limit { result = result.dropLast() }
  return String(result)
}

private func sleepValue(_ raw: Int) -> String? {
  switch HKCategoryValueSleepAnalysis(rawValue: raw) {
  case .inBed: "inBed"
  case .asleepUnspecified: "asleepUnspecified"
  case .asleepCore: "asleepCore"
  case .asleepDeep: "asleepDeep"
  case .asleepREM: "asleepREM"
  case .awake: "awake"
  default: nil
  }
}

/// HKWorkoutActivityType raw values and their Swift case names; anything newer reads as other.
private let workoutActivityNames: [UInt: String] = [
  1: "americanFootball", 2: "archery", 3: "australianFootball", 4: "badminton", 5: "baseball",
  6: "basketball", 7: "bowling", 8: "boxing", 9: "climbing", 10: "cricket", 11: "crossTraining",
  12: "curling", 13: "cycling", 14: "dance", 15: "danceInspiredTraining", 16: "elliptical",
  17: "equestrianSports", 18: "fencing", 19: "fishing", 20: "functionalStrengthTraining",
  21: "golf", 22: "gymnastics", 23: "handball", 24: "hiking", 25: "hockey", 26: "hunting",
  27: "lacrosse", 28: "martialArts", 29: "mindAndBody", 30: "mixedMetabolicCardioTraining",
  31: "paddleSports", 32: "play", 33: "preparationAndRecovery", 34: "racquetball", 35: "rowing",
  36: "rugby", 37: "running", 38: "sailing", 39: "skatingSports", 40: "snowSports", 41: "soccer",
  42: "softball", 43: "squash", 44: "stairClimbing", 45: "surfingSports", 46: "swimming",
  47: "tableTennis", 48: "tennis", 49: "trackAndField", 50: "traditionalStrengthTraining",
  51: "volleyball", 52: "walking", 53: "waterFitness", 54: "waterPolo", 55: "waterSports",
  56: "wrestling", 57: "yoga", 58: "barre", 59: "coreTraining", 60: "crossCountrySkiing",
  61: "downhillSkiing", 62: "flexibility", 63: "highIntensityIntervalTraining", 64: "jumpRope",
  65: "kickboxing", 66: "pilates", 67: "snowboarding", 68: "stairs", 69: "stepTraining",
  70: "wheelchairWalkPace", 71: "wheelchairRunPace", 72: "taiChi", 73: "mixedCardio",
  74: "handCycling", 75: "discSports", 76: "fitnessGaming", 77: "cardioDance", 78: "socialDance",
  79: "pickleball", 80: "cooldown", 82: "swimBikeRun", 83: "transition", 84: "underwaterDiving",
  3000: "other",
]
