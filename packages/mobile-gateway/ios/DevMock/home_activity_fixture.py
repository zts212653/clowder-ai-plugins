"""Synthetic host-authored Home projection. No runtime or device state is imported."""

THREAD = "thread_demo_main"
LIVE = "example-live"
CHILD = "example-child"
JOB = "example-job"
HOLD = "example-hold"
CAT = "example-cat"
PORTRAIT = "asset:sha256:" + "a" * 64
OTHER_PORTRAIT = "asset:sha256:" + "b" * 64


def trajectory():
    subject = {"invocationId": CHILD, "threadId": THREAD, "sessionId": "example-session"}
    events = [
        {"type": "text", "content": "Example progress"},
        {"type": "tool_use", "toolName": "check_example", "toolUseId": "example-call",
         "toolInput": {"target": "example fixture"}},
        {"type": "tool_result", "toolUseId": "example-call", "toolResultStatus": "ok",
         "content": [{"type": "text", "text": "Example tool output"}]},
    ]
    return {
        "invocationId": CHILD, "summary": subject,
        "promptInput": {"status": "available", "messages": [
            {"messageId": "msg_demo_main_0", "status": "available", "author": "user",
             "excerpt": "Check the example."},
            {"messageId": "msg_demo_missing", "status": "missing"},
        ]},
        "events": [{**subject, "catId": CAT, "eventNo": index, "event": event}
                   for index, event in enumerate(events)],
    }


def projection(now, configured, stopped, started):
    if configured == "older":
        return None
    turn = {
        "threadId": THREAD, "threadTitle": "Example conversation", "catId": CAT,
        "kind": "live_invocation", "executionId": LIVE, "turnInvocationId": CHILD,
        "startedAt": started, "cancelability": {
            "state": "cancelable", "target": {
                "kind": "live_invocation", "threadId": THREAD, "catId": CAT, "executionId": LIVE,
            },
        },
    }
    normal = {**turn, "executionId": "example-normal", "turnInvocationId": None,
              "threadTitle": "Example working turn",
              "cancelability": {"state": "not_cancelable", "reason": "foreign_principal"}}
    job = {
        "threadId": THREAD, "threadTitle": "Example conversation", "catId": CAT,
        "kind": "managed_command", "executionId": JOB, "startedAt": started,
        "deadlineAt": now + 900_000, "summary": "Example background job",
        "cancelability": {"state": "cancelable", "target": {"kind": "managed_command", "taskId": JOB}},
    }
    wait = {
        "waitId": HOLD, "catId": CAT, "threadId": THREAD, "threadTitle": "Example conversation",
        "summary": "Example timer", "wakeAt": now + 3_600_000, "since": started,
        "cancelability": {"state": "cancelable", "target": {"kind": "hold_ball", "taskId": HOLD}},
    }
    restart = {
        "taskId": "example-deployment", "taskTitle": "Example deployment wait", "threadId": THREAD,
        "registrantCatId": CAT, "state": "waiting_for_update", "nextStep": "Verify the update",
        "createdAt": started, "condition": {"kind": "new_ready_boot", "services": ["api", "web"]},
    }
    has_rows = configured in {"ready", "partial"}
    executions = [item for item in (turn, normal, job) if has_rows and item["executionId"] not in stopped]
    waits = [wait] if has_rows and HOLD not in stopped else []
    active = has_rows and LIVE not in stopped
    running_job = has_rows and JOB not in stopped
    active_source = {"scope": "all", "executions": executions, "waits": waits}
    if configured == "partial":
        active_source["unavailableProjectPaths"] = ["example-project"]
    return {
        "v": 1, "generatedAt": now,
        "sources": {
            "executions": {
                "status": "partial" if configured == "partial" else "ready", "data": active_source,
            },
            "schedule": {"status": "ready", "data": {"tasks": [], "syncedAt": now}},
            "deployment": {"status": "ready", "data": {
                "items": [restart] if has_rows else [], "candidate": None, "scope": "all", "projectPath": None,
            }},
        },
        "model": {
            "needsLook": [{
                "id": "working:example-live", "kind": "working",
                "entry": {"execution": turn, "companionJobs": 0, "anomalous": True,
                          "liveness": {"kind": "recent", "elapsedMs": 960_000}},
            }] if active else [],
             "working": [{"execution": normal, "companionJobs": 0, "anomalous": False}] if has_rows else [],
            "workingByCat": [{"catId": CAT, "count": 1}] if has_rows else [],
            "jobs": [{
                "execution": job, "elapsedMs": now - started, "limitMs": job["deadlineAt"] - started,
                "progressPct": 34, "overdue": False,
            }] if running_job else [],
            "scheduledToday": [{
                "id": f"hold:{HOLD}", "kind": "hold", "fireAt": wait["wakeAt"],
                "overdue": False, "overdueMs": -3_600_000, "wait": wait,
            }] if waits else [],
            "scheduledLater": [], "scheduledLaterCount": 0,
            "waitingForRestart": [restart] if has_rows else [], "restartReadyCount": 0,
            "restartImpact": {"workingTurns": int(has_rows) + int(active), "backgroundJobs": int(running_job), "releases": None},
            "hasAnyContent": has_rows,
        },
    }
