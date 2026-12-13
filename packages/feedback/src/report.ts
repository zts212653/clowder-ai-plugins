export type ReportMode = 'summary' | 'diagnosis' | 'feature';
export const diagnosisError = '诊断稿缺少可核验的根因假设、证据与反证、置信度、定位或验证取证步骤。草稿已保留，可重新准备材料并分析。';

export const summaryHeader = '> **摘要稿（未排查）**\n\n';
function completeDiagnosis(body: string, sourceCount: number) {
  // Only accept evidence from this report. Exclude quoted material and keep commands in code blocks.
  const sections = body.replace(/^>.*$/gm, '').split(/^##[ \t]+/m).slice(1)
    .map(section => section.replace(/\*\*|__/g, '').trim());
  const read = (heading: RegExp) => sections.find(section => heading.test(section))?.split('\n').slice(1).join('\n').trim() ?? '';
  const causes = read(/^(?:[一1][.、)）]\s*)?根因假设/);
  const signals = read(/^(?:[二2][.、)）]\s*)?定位线索/);
  const verify = read(/^(?:[三3][.、)）]\s*)?最小复现.*验证/);
  const collect = read(/^(?:[四4][.、)）]\s*)?证据缺口.*取证/);
  const references = sections.join('\n').match(/\bE\d+\b/gi) ?? [];
  const confidence = /置信度[^\n]{0,15}(?:高|中|低|\d+%)/.test(causes) ||
    causes.split('\n').some((line, index, rows) => {
      const column = line.split('|').findIndex(cell => cell.includes('置信度'));
      return line.includes('|') && column >= 0 && /^(高|中|低|\d+%)/.test(rows[index+2]?.split('|')[column]?.trim() ?? '');
    });
  const command = /\b(?:git (?:rev-parse|log|status)|rg|grep|Get-Content|Select-String|Get-ChildItem)\s+\S+|\b[A-Z][A-Z_]{3,}=\S+/.test(collect);
  const target = /\.log\b|\.ndjson\b|\.jsonl\b|\/api\/\S+|reqId|statusCode|errorType|pluginId|component|err\.message|responseTime|event_loop_|\.tsx?\b|\.m?js\b/i.test(collect);
  return /支持证据|证据支持/.test(causes) && /反证|排除依据/.test(causes) &&
    confidence && /\bE[1-9]\d*\b/i.test(causes) && references.every(ref => /^E[1-9]/i.test(ref) && Number(ref.slice(1)) <= sourceCount) &&
    signals.length >= 8 && verify.length >= 10 && /核对|确认|应|预期|观察|比较|验证|检查|对比|若|如果|则|是否|查看|记录|返回/.test(verify) &&
    (command || (target && /记录|查|取|选|打开|执行|复现|保存|对照|导出|观察|捕获|开启|过滤/.test(collect)));
}

/** Read human-friendly Markdown and the legacy JSON report, allowing the normal
 * Client signature outside the report. Never evaluate model output as markup. */
export function parseReport(content: string, mode?: ReportMode, sourceCount = 5): {title: string; body: string} | undefined {
  const stripSignature = (value: string) => value.trim().replace(/(?:\n\s*)?\[[^\]\n]{1,120}\/[^\]\n]{1,120}\]\s*$/u, '').trim();
  const raw = stripSignature(content);
  const cleaned = /^\s*\x60{3}(?:json|markdown|md)?\s*\n([\s\S]*)\n\x60{3}\s*$/.exec(raw)?.[1]?.trim() ?? raw;
  let title: unknown; let body: unknown;
  if (cleaned.startsWith('{')) {
    let value: unknown;
    try { value = JSON.parse(cleaned); } catch { return undefined; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    ({title, body} = value as Record<string, unknown>);
    if (typeof body === 'string' && !body.includes('\n') && body.includes('\\n')) body = body.replaceAll('\\n', '\n');
  } else {
    const match = /(?:^|\n)#\s+([^\n]+)\n+([\s\S]+)$/.exec(cleaned);
    title = match?.[1]; body = match?.[2];
  }
  if (typeof title !== 'string' || typeof body !== 'string' || !title.trim() || !body.trim() || title.length > 200 || body.length > 100_000) return undefined;
  // Chinese labels with a colon inside closing ** are not right-flanking
  // emphasis in CommonMark. Keep the label bold and move its punctuation out.
  const resolved = stripSignature(body).replace(/^>\s*\*\*(?:诊断分析稿|摘要稿（未排查）)\*\*\s*/u, '');
  if (!resolved || (mode === 'diagnosis' && !completeDiagnosis(resolved, sourceCount))) return undefined;
  const label = mode === 'diagnosis' ? '> **诊断分析稿**\n\n' : mode === 'summary' ? summaryHeader : '';
  return {title: title.trim(), body: label + resolved.slice(0,100_000-label.length).replace(/\*\*((?:事实|推测|未验证|预期|实际)(?:[（(][^\n)）]{1,40}[)）])?)[：:]\*\*/g, '**$1**：')};
}
