interface EditorSettings {
	get(setting: string): unknown;
}

export const INDENT_SETTINGS = ["tabSize", "indentSize", "insertSpaces", "detectIndentation"];

// The class language decides first.
const LANGUAGES = ["objectscript-class", "objectscript", "objectscript-int", "objectscript-macros"];

// None while `editor.detectIndentation` is on: VS Code then detects per file, and the unit is a folder's.
export function indentUnit(editor: (languageId: string) => EditorSettings): string | undefined {
	for (const language of LANGUAGES) {
		const settings = editor(language);
		if (settings.get("detectIndentation") !== false) continue;
		const tabSize = settings.get("tabSize");
		const indentSize = settings.get("indentSize");
		const size = typeof indentSize === "number" ? indentSize : tabSize;
		// With tabs and a level that is no tab wide, VS Code's levels are no multiple of one string.
		if (settings.get("insertSpaces") === false) return size === tabSize ? "\t" : undefined;
		return typeof size === "number" && Number.isInteger(size) && size > 0 && size <= 100 ? " ".repeat(size) : undefined;
	}
	return undefined;
}
