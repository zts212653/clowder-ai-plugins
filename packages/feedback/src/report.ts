export type ReportMode = 'summary' | 'diagnosis' | 'feature';
const diagnosisPrefix = '诊断稿缺少可核验的根因假设、证据与反证、置信度、定位或验证取证步骤。';
export const diagnosisError = `${diagnosisPrefix}草稿已保留，可重新准备材料并分析。`;

/** A safe, fixed-label explanation. Never interpolate model text here: the
 * caller may only surface which fields were missing, not the raw reply. */
export function diagnosisErrorFor(gaps: readonly string[]): string {
  return gaps.length
    ? `${diagnosisPrefix}具体缺项：${gaps.join('；')}。草稿已保留，可继续编辑原草稿或导出/复制摘要，也可重新准备材料并分析。`
    : diagnosisError;
}

export const summaryHeader = '> **摘要稿（未排查）**\n\n';
export function diagnosisGaps(body: string, sourceCount: number): string[] {
  const gaps: string[] = [];
  // Only accept evidence from this report. Exclude quoted material and keep commands in code blocks.
  const unquoted = body.replace(/^[ \t]*>.*$/gm, '');
  const sections = unquoted.split(/^##[ \t]+/m).slice(1)
    // Preserve bold hypothesis headings before removing emphasis. Plain references are still prose.
    .map(section => section.replace(/^(\*\*|__)(?=(?:H\d|假设)[^\n]*\1)/gim, '### ').replace(/\*\*|__/g, '').trim());
  const read = (heading: RegExp) => sections.find(section => heading.test(section))?.split('\n').slice(1).join('\n').trim() ?? '';
  const causes = read(/^(?:[一1][.、)）]\s*)?根因假设/);
  const signals = read(/^(?:[二2][.、)）]\s*)?定位线索/);
  const verify = read(/^(?:[三3][.、)）]\s*)?最小复现.*验证/);
  const collect = read(/^(?:[四4][.、)）]\s*)?证据缺口.*取证/);
  const references = unquoted.match(/\bE\d+\b/gi) ?? [];
  // The leading hypothesis must supply its own evidence, counterevidence and confidence.
  const [leading = '', first] = causes.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '')
    .split(/^#{3,6}[ \t]+(?:H[1-9]\d*|假设[ \t]*(?:[1-9]\d*|[A-Z]))[ \t]*[：:]?[ \t]*/im, 2);
  const primary = first !== undefined && !/支持证据|证据支持|反证|排除依据|置信度/.test(leading) ? first : leading;
  // Normalize a Markdown evidence table to the same labelled fields as a prose hypothesis.
  const lines = primary.split('\n');
  const header = lines.findIndex(row => row.includes('|') && /支持证据|证据支持/.test(row));
  const facts = header >= 0 && /^[\s|:-]+$/.test(lines[header+1] ?? '')
    ? lines[header]!.split('|').map((label,i) => label.trim() + ' ' + (lines[header+2]?.split('|')[i] ?? '').trim()).join('\n')
    : primary;
  const substantive = (text = '') => text
    .replace(/(?:暂无|没有|尚无|未见|无)(?:直接|明确|明显|相关|已知|有效|任何)?(?:反证|支持证据|排除依据)/g, '')
    .replace(/(?:\b[EH]\d+\b|根因|假设|机制|原因|线索|证据|待核实|待确认|待验证|待补充|待补齐|有问题|\bTBD\b|\bTODO\b|未知|暂无|不清楚|未确定|未提供|缺失)/gi, '')
    .replace(/[^\p{L}\p{N}]/gu, '').length >= 3;
  // A leading confidence annotation can precede the mechanism in a hypothesis title.
  const labelled = facts.replace(/^[（(]置信度[：:][ \t]*(?:高|中|低|\d+%)(?:[，,][^（）()\n]*)?[）)]/, '');
  // A field may discuss its own title, e.g. “反证：暂无直接反证。仍需排除…”.
  const fields = labelled.split(/(?<![\p{L}\p{N}])(支持证据|证据支持|反证(?:与未排除|\s*[/／]\s*排除依据)?|排除依据(?:\s*[/／]\s*反证)?|置信度)/u);
  const detail = (label: RegExp) => {
    const index = fields.findIndex((token,i) => i % 2 === 1 && label.test(token));
    return index > 0 ? fields[index + 1] ?? '' : '';
  };
  const support = detail(/支持证据|证据支持/);
  const confidence = /置信度[^\n]{0,25}(?:高|中|低|\d+%)/.test(facts) ||
    lines.some((line, index) => {
      const column = line.split('|').findIndex(cell => cell.includes('置信度'));
      return line.includes('|') && column >= 0 && /^(高|中|低|\d+%)/.test(lines[index+2]?.split('|')[column]?.trim() ?? '');
    });
  const command = /\b(?:git (?:rev-parse|log|status)|rg|grep|Get-Content|Select-String|Get-ChildItem)\s+\S+|\b[A-Z][A-Z_]{3,}=\S+/.test(collect);
  const source = /\.log\b|\.ndjson\b|\.jsonl\b|\/api\/\S+|日志|网络面板|Network|\.tsx?\b|\.m?js\b/i;
  const field = /reqId|statusCode|errorType|pluginId|component|err\.message|responseTime|event_loop_|\bHTTP\b|时间戳|耗时|错误码|时间窗|错误栈|请求路径|状态码/i;
  if (!substantive(fields[0])) gaps.push('根因假设（首假设及机制）');
  if (!substantive(support) || !/\bE[1-9]\d*\b/i.test(support)) gaps.push('支持证据（来自本次材料的 E 编号）');
  if (!substantive(detail(/反证|排除依据/))) gaps.push('反证或排除依据');
  if (!confidence) gaps.push('置信度');
  if (!references.every(ref => /^E[1-9]/i.test(ref) && Number(ref.slice(1)) <= sourceCount))
    gaps.push(`材料编号超出本次材料范围（E1–E${Math.max(1, sourceCount)}）`);
  if (!substantive(signals) || !(/\bE\d+\b|\d\d:\d\d/.test(signals) || source.test(signals) || field.test(signals)))
    gaps.push('定位线索（事件、来源或字段）');
  if (!(verify.length >= 10 && /核对|应|预期|观察|比较|验证|检查|对比|若|如果|则|是否|查看|记录|返回/.test(verify) &&
    (source.test(verify) || field.test(verify) || /打开|点击|选择|刷新|输入|发送|提交|切换|启动|运行|执行|重试|重现|复现|加载|创建|保存|上传|导出|下载|登录|访问|请求|重连|触发|重复|操作/.test(verify))))
    gaps.push('最小复现与验证');
  if (!(command || (source.test(collect) && (field.test(collect) || /过滤|筛选|搜索|匹配/.test(collect)) &&
    /记录|查|取|选|打开|执行|复现|保存|对照|导出|观察|捕获|开启|过滤|搜索/.test(collect))))
    gaps.push('取证命令或来源字段动作');
  return gaps;
}

export type ParsedReport = {title: string; body: string};
export type ReportInspection = {report?: ParsedReport; gaps: string[]};

/** Read human-friendly Markdown and the legacy JSON report, allowing the normal
 * Client signature outside the report. Never evaluate model output as markup.
 * A rejected diagnosis returns only fixed gap labels, never reply text. */
export function inspectReport(content: string, mode?: ReportMode, sourceCount = 5): ReportInspection {
  const stripSignature = (value: string) => value.trim().replace(/(?:\n\s*)?\[[^\]\n]{1,120}\/[^\]\n]{1,120}\]\s*$/u, '').trim();
  const raw = stripSignature(content);
  const cleaned = /^\s*\x60{3}(?:json|markdown|md)?\s*\n([\s\S]*)\n\x60{3}\s*$/.exec(raw)?.[1]?.trim() ?? raw;
  let title: unknown; let body: unknown;
  if (cleaned.startsWith('{')) {
    let value: unknown;
    try { value = JSON.parse(cleaned); } catch { return {gaps: []}; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {gaps: []};
    ({title, body} = value as Record<string, unknown>);
    if (typeof body === 'string' && !body.includes('\n') && body.includes('\\n')) body = body.replaceAll('\\n', '\n');
  } else {
    const match = /(?:^|\n)#\s+([^\n]+)\n+([\s\S]+)$/.exec(cleaned);
    title = match?.[1]; body = match?.[2];
  }
  if (typeof title !== 'string' || typeof body !== 'string' || !title.trim() || !body.trim() || title.length > 200 || body.length > 100_000) return {gaps: []};
  // Chinese labels with a colon inside closing ** are not right-flanking
  // emphasis in CommonMark. Keep the label bold and move its punctuation out.
  const resolved = stripSignature(body).replace(/^>\s*\*\*(?:诊断分析稿|摘要稿（未排查）)\*\*\s*/u, '');
  if (!resolved) return {gaps: []};
  if (mode === 'diagnosis') {
    const gaps = diagnosisGaps(resolved, sourceCount);
    if (gaps.length) return {gaps};
  }
  const label = mode === 'diagnosis' ? '> **诊断分析稿**\n\n' : mode === 'summary' ? summaryHeader : '';
  return {gaps: [], report: {title: title.trim(), body: label + resolved.slice(0,100_000-label.length).replace(/\*\*((?:事实|推测|未验证|预期|实际)(?:[（(][^\n)）]{1,40}[)）])?)[：:]\*\*/g, '**$1**：')}};
}

export function parseReport(content: string, mode?: ReportMode, sourceCount = 5): ParsedReport | undefined {
  return inspectReport(content, mode, sourceCount).report;
}
