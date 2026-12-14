import { sanitize } from './sanitize.js';

type Row = Record<string, unknown>;
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const httpNumber = (value: unknown) => typeof value === 'string' && /^\d{2,3}$/.test(value) ? Number(value) : number(value);
const label = (value: unknown) => typeof value === 'string' && /^[\w.$:-]{1,96}$/.test(value) ? sanitize(value) : undefined;
const timestamp = (time: number) => new Date(time).toISOString();

function route(value: unknown) {
  if (typeof value !== 'string') return;
  const path = value.split(/[?#]/, 1)[0]!.replace(/^https?:\/\/[^/]+/i, '');
  if (!/^\/(?:api|v1|healthz?|ws)(?:\/|$)/.test(path)) return '[PATH]';
  const parts = path.split('/');
  return parts.slice(0, 12).map((part, index) => {
    if (!part) return '';
    if (/^(?:threads|sessions|invocations|messages|users|accounts|html-preview|uploads|attachments|tokens|credentials)$/i.test(parts[index - 1]!)
      || !/^[a-z][a-z0-9_.-]{0,63}$/i.test(part) || /(?:[0-9a-f]{10,}|_[0-9a-z]{12,})/i.test(part)) return '[ID]';
    return sanitize(part);
  }).join('/');
}

// Project logs are untrusted. Scrub each scalar before quoting or clipping it;
// never carry arbitrary nested objects, request headers, payloads or raw stacks.
function message(value: unknown, limit = 500) {
  if (typeof value !== 'string' || !value) return;
  const line = value.slice(0, 2048).split(/[\r\n]/, 1)[0]!;
  if (/-----BEGIN .*?(?:PRIVATE KEY|CERTIFICATE)-----/i.test(line)) return '[REDACTED]';
  return sanitize(line
    .replace(/(?:https?:\/\/|\/api\/)[^\s<>"']+/gi, raw => route(raw) ?? '[PATH]')
    .replace(/(?:^|[\s"'(])(?:[A-Z]:[\\/]|\\\\|\/(?!api\/))[^\r\n"'<>]*/gi, ' [PATH]')
    .replace(/(["']?(?:[\w-]*(?:token|secret|password|credential|cookie|authorization|api[_-]?key)|(?:thread|user|owner|cat|session|invocation|request)[_-]?id|headers|body|payload|prompt)["']?\s*[:=]\s*).*/i, '$1[REDACTED]'))
    .slice(0, limit);
}

function stack(value: unknown) {
  if (typeof value !== 'string') return;
  const frames = value.slice(0, 4096).split('\n', 6).flatMap(line => {
    const match = /^\s*at (?:async )?([\w.$<>]+ )?\(?(?:.*[\\/])?([\w.-]+\.[cm]?[jt]sx?:\d+:\d+)\)?\s*$/.exec(line);
    return match ? [sanitize('at ' + (match[1] ?? '') + match[2])] : [];
  });
  return frames.slice(0, 2).join(' | ') || undefined;
}

function tripwireFields(row: Row) {
  const topFrames = Array.isArray(row.topFrames) ? row.topFrames.slice(0, 3).flatMap(raw => {
    const frame = object(raw);
    if (typeof frame.file !== 'string' || !/^[\w.-][\w./-]{0,179}\.[jt]s$/.test(frame.file) || frame.file.includes('..')) return [];
    return [{
      file: sanitize(frame.file), function: label(frame.function), line: number(frame.line),
      selfSamples: number(frame.selfSamples), nativeSamples: number(frame.nativeSamples),
    }];
  }) : undefined;
  return {
    kind: label(row.kind), phase: label(row.phase), status: label(row.status), attribution: label(row.attribution),
    thresholdMs: number(row.thresholdMs), episodeElapsedMs: number(row.episodeElapsedMs),
    sampleCount: number(row.sampleCount), uncoveredMs: number(row.uncoveredMs), droppedRecords: number(row.droppedRecords),
    topFrames,
  };
}

type Entry = { time: number; source: string; row: Row; plain: boolean };
type Sample = { source: string; name: string; bytes: Buffer };

export function summarizeEvidence(samples: Sample[], cutoff: number, now: number, maxBytes: number, tailCut: boolean) {
  const levels = new Map<number, number>();
  let malformed = 0;
  let outside = 0;
  let untimed = 0;
  const entries: Entry[] = [];
  for (const { source, bytes } of samples) {
    for (const line of bytes.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let row: Row;
      const plain = !line.trimStart().startsWith('{');
      if (!plain) {
        try { row = object(JSON.parse(line)); }
        catch { malformed++; continue; }
      } else {
        const stamp = /^\[(?:main )?(\d{4}-\d{2}-\d{2}T[^\]]+)\]/.exec(line);
        if (source === 'tripwire' || (source.endsWith('.log') && !stamp)
          || /\[(?:api|web|redis)\]\s+(?:env|cwd|spawn):/i.test(line)) continue;
        if (!/error|warn|fail|timeout|exited early|错误|失败|超时/i.test(line)) continue;
        row = { time: stamp?.[1], msg: stamp ? line.slice(stamp[0].length).trim() : line };
      }
      const raw = row.observedAt ?? row.time;
      const time = typeof raw === 'string' ? Date.parse(raw) : number(raw);
      if (time === undefined || !Number.isFinite(time)) {
        if (raw !== undefined || !plain) { malformed++; continue; }
        untimed++;
      } else if (time < cutoff || time > now) { outside++; continue; }
      const level = httpNumber(row.level);
      if (level !== undefined) levels.set(level, (levels.get(level) ?? 0) + 1);
      entries.push({ time: time ?? now, source, row, plain });
    }
  }

  // Pino serializes method and URL on the incoming line, status on completion.
  // Request counters can restart in different API processes.
  const requests = new Map<string, Row>();
  const aliases = new Map<string, string>();
  const independent = new Set<string>();
  let httpErrors = 0;
  let tripwires = 0;
  let matched = 0;
  type Group = { first: number; last: number; count: number; priority: number; details: Row; peak?: number };
  const groups: Group[] = [];
  const recent = new Map<string, Group>();
  for (const { row, time, source, plain } of entries.sort((a, b) => a.time - b.time)) {
    const request = object(row.req);
    const id = typeof row.reqId === 'string' ? row.reqId : '';
    const key = String(number(row.pid)) + ':' + id;
    if (id && request.method) requests.set(key, request);
    const context = requests.get(key) ?? request;
    const statusCode = httpNumber(row.statusCode ?? object(row.res).statusCode);
    if (id && statusCode) requests.delete(key);
    const kind = label(row.kind);
    const tripwire = (source === 'api' || source === 'tripwire') && kind && (/^event_loop_(stall|observer_gap|observer_suppressed)$/.test(kind)
      || (kind === 'event_loop_tripwire' && row.status === 'unavailable'));
    if (source === 'tripwire' && !tripwire) continue;
    if (tripwire) {
      const mirror = JSON.stringify([row.pid, row.episode, kind, row.phase, row.observedAt ?? row.time]);
      if (source === 'tripwire') independent.add(mirror);
      else if (independent.has(mirror)) continue;
      tripwires++;
    }
    const level = httpNumber(row.level);
    if (statusCode && statusCode >= 400) httpErrors++;
    else if (!tripwire && (level ?? 0) < 40 && !plain) continue;
    matched++;

    const method = label(row.method ?? context.method);
    const err = object(row.err);
    // Pino's msg and a structured top-level message are different fields. Keep
    // the latter when they disagree instead of flattening one into the other.
    const logMessage = message(row.msg);
    const topLevelMessage = message(row.message);
    const details = {
      source, level, method, path: route(row.path ?? context.path), url: route(row.url ?? context.url), statusCode,
      pluginId: label(row.pluginId), component: label(row.component ?? row.module), reason: message(row.reason, 240),
      code: label(row.code ?? err.code), errorType: label(err.type), message: logMessage ?? topLevelMessage,
      ...(logMessage !== undefined && topLevelMessage !== undefined && logMessage !== topLevelMessage ? { topLevelMessage } : {}),
      err: err.message || err.stack ? { message: message(err.message), stack: stack(err.stack) } : undefined,
      ...(tripwire ? tripwireFields(row) : {}),
    };
    const duration = number(row.dur ?? row.durationMs ?? row.responseTime);
    const signature = JSON.stringify(details);
    const previous = recent.get(signature);
    if (previous && time - previous.first <= 60_000) {
      previous.last = time;
      previous.count++;
      if (duration !== undefined) previous.peak = Math.max(previous.peak ?? duration, duration);
      continue;
    }
    if (id && !aliases.has(key)) aliases.set(key, /^req-[a-z0-9]{1,10}$/i.test(id) ? id : 'r#' + (aliases.size + 1));
    const priority = (level ?? 0) >= 50 || (statusCode ?? 0) >= 500 || tripwire ? 2 : statusCode ? 1 : 0;
    const group = {
      first: time, last: time, count: 1, priority, peak: duration,
      details: { time: row.time === undefined && row.observedAt === undefined ? undefined : timestamp(time),
        reqId: id ? aliases.get(key) : undefined, ...details, dur: duration },
    };
    groups.push(group);
    recent.set(signature, group);
  }

  const sources = [...new Set(samples.map(sample => sample.source))].join(',') || '无';
  const bytes = samples.reduce((total, sample) => total + sample.bytes.length, 0);
  const counts = [...levels].sort(([a], [b]) => a - b).map(([level, count]) => 'level' + level + '=' + count);
  const summary = [
    '覆盖摘要', timestamp(cutoff) + ' 至 ' + timestamp(now), '来源=' + sources, '文件=' + ([...new Set(samples.map(file=>file.name))].join(',') || '无'), '已读=' + samples.length + '段/' + bytes + 'B',
    '窗内样本=' + entries.length,
    ...counts, 'HTTP>=400=' + httpErrors, 'tripwire=' + tripwires, '无时间=' + untimed,
    '窗外=' + outside, '无法解析=' + malformed, '匹配=' + matched, '分组=' + groups.length,
    ...(tailCut ? ['采样截断'] : []),
    ...(!matched ? ['时间窗内没有匹配日志，不代表没有发生错误。'] : []),
  ].join(' ');
  let remaining = Math.min(maxBytes, 32 * 1024) - Buffer.byteLength(summary + ' 摘要截断');
  if (remaining < 0) return Buffer.byteLength('覆盖摘要已截断') <= maxBytes ? '覆盖摘要已截断' : '';
  const selected: { index: number; line: string }[] = [];
  const ranked = groups.map((group, index) => ({ ...group, index })).sort((a, b) => b.priority - a.priority || b.index - a.index);
  for (const { details, count, last, peak, index } of ranked) {
    const line = JSON.stringify(count === 1 ? details : { ...details, count, last: details.time ? timestamp(last) : undefined, maxDur: peak });
    const cost = Buffer.byteLength(line) + 1;
    if (cost > remaining) continue;
    selected.push({ index, line });
    remaining -= cost;
  }
  return [
    summary + (selected.length < groups.length ? ' 摘要截断' : ''),
    ...selected.sort((a, b) => a.index - b.index).map(item => item.line),
  ].join('\n');
}
