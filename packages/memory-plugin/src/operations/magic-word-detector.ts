const liveWords = [
	"星星罐子",
	"脚手架",
	"第一性原理",
	"数学之美",
	"补锅匠",
	"四象限",
	"unknown-first",
	"钛合金裤衩子",
	"钛合金内裤",
	"防弹内裤",
	"汉弗莱喵",
] as const;

/** Literal F227 locations. Backfill applies its own confidence to the configured governance vocabulary. */
export function detectMagicWords(
	content: string,
	words: readonly string[] = liveWords,
) {
	return words
		.flatMap((word) => {
			const hits: { word: string; index: number }[] = [];
			for (
				let index = content.indexOf(word);
				index !== -1;
				index = content.indexOf(word, index + word.length)
			) {
				hits.push({ word, index });
			}
			return hits;
		})
		.sort((left, right) => left.index - right.index);
}
