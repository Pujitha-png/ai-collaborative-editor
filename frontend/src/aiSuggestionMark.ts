import { Mark, mergeAttributes } from "@tiptap/core";

export const AiSuggestionMark = Mark.create({
  name: "aiSuggestion",

  inclusive: false,

  parseHTML() {
    return [
      {
        tag: 'span[data-testid="ai-suggestion-accepted"]',
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-testid": "ai-suggestion-accepted",
        class: "ai-suggestion-accepted",
      }),
      0,
    ];
  },
});
