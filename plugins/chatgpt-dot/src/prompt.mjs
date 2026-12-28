const MAX_CHARS = 200_000;

const SYSTEM_END = "\n</system>\n\n";
const MEMORY = /^## (关于用户（活记忆）|About the User \(Living Memory\))$/m;

/**
 * What leaves for ChatGPT: the conversation and the request, as they are. Clowder's own system prompt and
 * environment block (memory about the user, teammates) stay on this computer.
 *
 * Clowder's background jobs (sorting memory, grouping topics) are not sent at all. They run without a topic, and do
 * not open with a header such as [小明] like a conversation does; neither does a private block this version does not know.
 */
export function outgoingPrompt(blocks, topicId) {
  let text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n\n");
  if (text.startsWith("<system>")) {
    const end = text.indexOf(SYSTEM_END);
    text = end < 0 ? "" : text.slice(end + SYSTEM_END.length);
  }
  text = text.replace(/^<environment(_update)?>\n[\s\S]*?\n<\/environment\1>\n\n/gm, "").trim();
  if (!topicId || !/^(\[[^{]|<group_message )/.test(text)) {
    throw new Error("这段内容不像话题里的对话，可能带着你的私人记忆，所以没有发给 ChatGPT。如果你是在话题里 @Dot 时看到这句，请更新 Dot 插件。");
  }
  // The heading of the memory comes after the topic titles, which can hold line breaks and so end the block early.
  if (MEMORY.test(text)) {
    throw new Error("去掉猫咖的内部信息之后，里面还有「关于用户（活记忆）」这个标题，所以没有发给 ChatGPT。可能是某个话题的标题里带了 </environment>，也可能是对话里贴了这一行。");
  }
  if (text.length > MAX_CHARS) text = `（前文过长，已省略）\n${text.slice(-MAX_CHARS)}`;
  return text;
}
