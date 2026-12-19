import Foundation

public struct HomeHappeningNow: Decodable, Sendable {
    public enum Coverage: String, Decodable, Sendable {
        case ready, partial, unavailable
    }

    public struct Sources: Decodable, Sendable {
        public struct ExecutionSource: Decodable, Sendable {
            public struct Snapshot: Decodable, Sendable {
                public let executions: [HomeLiveExecution]
                public let waits: [HomeHoldWait]
            }

            public let status: Coverage
            public let data: Snapshot?
        }

        public struct Source: Decodable, Sendable {
            public let status: Coverage
        }

        public struct DeploymentSource: Decodable, Sendable {
            public struct Snapshot: Decodable, Sendable {
                public struct Candidate: Decodable, Sendable {
                    public let satisfiableCount: Int
                    public let unknownCount: Int
                }

                public let candidate: Candidate?
            }

            public let status: Coverage
            public let data: Snapshot?
        }

        public let executions: ExecutionSource
        public let schedule: Source
        public let deployment: DeploymentSource
    }

    public struct Model: Decodable, Sendable {
        public struct WorkingCat: Decodable, Sendable, Identifiable {
            public let catId: String
            public let count: Int
            public var id: String { catId }
        }

        public struct Impact: Decodable, Sendable {
            public let workingTurns: Int
            public let backgroundJobs: Int
            public let releases: Int?
        }

        public let needsLook: [HomeNeedsLookEntry]
        public let working: [HomeWorkingEntry]
        public let workingByCat: [WorkingCat]
        public let jobs: [HomeJobEntry]
        public let scheduledToday: [HomeScheduledEntry]
        public let scheduledLater: [HomeScheduledEntry]
        public let scheduledLaterCount: Int
        public let waitingForRestart: [HomeRestartWait]
        public let restartReadyCount: Int
        public let restartImpact: Impact
        public let hasAnyContent: Bool
    }

    public let v: Int
    public let generatedAt: EpochMs
    public let sources: Sources
    public let model: Model
}

public struct HomeCancelability: Decodable, Sendable {
    public struct Target: Decodable, Sendable {
        public let kind: String
        public let taskId: String?
        public let executionId: String?
        public let threadId: String?
        public let catId: String?
    }

    public let state: String
    public let reason: String?
    public let target: Target?
}

public struct HomeLiveExecution: Decodable, Sendable, Identifiable {
    public let executionId: String
    public let turnInvocationId: String?
    public let threadId: String
    public let threadTitle: String?
    public let projectPath: String?
    public let catId: String
    public let kind: String
    public let executionKind: String?
    public let startedAt: EpochMs
    public let deadlineAt: EpochMs?
    public let summary: String?
    public let watchMode: Bool?
    public let cancelability: HomeCancelability

    public var id: String {
        [threadId, catId, kind, executionId, String(startedAt), turnInvocationId ?? ""].joined(separator: "\u{0}")
    }

    public var canInspect: Bool {
        if kind == "managed_command" { return true }
        return kind == "live_invocation" && turnInvocationId != nil
    }

    public var canStop: Bool {
        guard cancelability.state == "cancelable", let target = cancelability.target else { return false }
        switch kind {
        case "live_invocation":
            return turnInvocationId != nil && target.kind == kind && target.executionId == executionId
                && target.threadId == threadId && target.catId == catId
        case "managed_command":
            return target.kind == kind && target.taskId == executionId
        default:
            return false
        }
    }
}

public struct HomeHoldWait: Decodable, Sendable {
    public let waitId: String
    public let catId: String
    public let threadId: String
    public let threadTitle: String?
    public let projectPath: String?
    public let summary: String?
    public let wakeAt: EpochMs
    public let cancelability: HomeCancelability

    public var canCancel: Bool {
        cancelability.state == "cancelable" && cancelability.target?.kind == "hold_ball"
            && cancelability.target?.taskId == waitId
    }
}

public struct HomeWorkingEntry: Decodable, Sendable, Identifiable {
    public struct Activity: Decodable, Sendable {
        public struct Step: Decodable, Sendable {
            public let toolName: String?
        }

        public let kind: String
        public let elapsedMs: EpochMs
        public let level: String?
        public let errorTail: Bool?
        public let step: Step?
    }

    public let execution: HomeLiveExecution
    public let liveness: Activity?
    public let companionJobs: Int
    public let anomalous: Bool
    public var id: String { execution.id }
}

public struct HomeJobEntry: Decodable, Sendable, Identifiable {
    public let execution: HomeLiveExecution
    public let elapsedMs: EpochMs
    public let limitMs: EpochMs?
    public let progressPct: Int?
    public let overdue: Bool
    public var id: String { execution.id }
}

public struct HomeScheduledEntry: Decodable, Sendable, Identifiable {
    public struct Schedule: Decodable, Sendable {
        public struct Trigger: Decodable, Sendable {
            public let type: String
            public let ms: EpochMs?
            public let expression: String?
        }

        public struct Display: Decodable, Sendable {
            public let label: String
        }

        public let display: Display?
        public let subjectPreview: String?
        public let deliveryThreadId: String?
        public let targetCatId: String?
        public let trigger: Trigger
    }

    public let id: String
    public let fireAt: EpochMs
    public let overdue: Bool
    public let overdueMs: EpochMs
    public let wait: HomeHoldWait?
    public let task: Schedule?
}

public struct HomeRestartWait: Decodable, Sendable, Identifiable {
    public struct Condition: Decodable, Sendable {
        public let kind: String
        public let revision: String?
        public let services: [String]
    }

    public let taskId: String
    public let taskTitle: String
    public let threadId: String
    public let threadTitle: String?
    public let projectPath: String?
    public let registrantCatId: String?
    public let state: String
    public let stateReason: String?
    public let nextStep: String?
    public let createdAt: EpochMs?
    public let matchedAt: EpochMs?
    public let condition: Condition

    public var id: String { taskId }
}

public struct HomeNeedsLookEntry: Decodable, Sendable, Identifiable {
    public enum Entry: Sendable {
        case working(HomeWorkingEntry)
        case job(HomeJobEntry)
        case scheduled(HomeScheduledEntry)
    }

    public let id: String
    public let entry: Entry

    private enum CodingKeys: String, CodingKey { case id, kind, entry }
    private enum Kind: String, Decodable { case working, job, scheduled }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        switch try container.decode(Kind.self, forKey: .kind) {
        case .working: entry = .working(try container.decode(HomeWorkingEntry.self, forKey: .entry))
        case .job: entry = .job(try container.decode(HomeJobEntry.self, forKey: .entry))
        case .scheduled: entry = .scheduled(try container.decode(HomeScheduledEntry.self, forKey: .entry))
        }
    }
}
