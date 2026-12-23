import { describe, it, expect } from "vitest";
import { titleFrom } from "./title";

describe("titleFrom", () => {
  it.each([
    // Real caption text whose title used to stop mid-phrase.
    ["No matter how much you prepare, occasionally things just go wrong up there.", "No matter how much you prepare…"],
    ["Easter is something like our birthday we celebrate; when we were born", "Easter is something like our birthday we celebrate…"],
    ["notice how the pie chart is linked to the bar chart on the right", "Notice how the pie chart is linked…"],
    ["Of course I’ve told you about the egg now, haven't I", "Of course I’ve told you about the egg now…"],
    // Short enough to keep whole.
    ["What if you just don't use it?", "What if you just don't use it?"],
    ["I quit my job.", "I quit my job"],
    ["iPhone sales fell.", "iPhone sales fell"],
    ["that is what it is", "That is what it is"],
    ["", "Highlight"],
    ["...", "Highlight"],
  ])("%s", (text, title) => {
    expect(titleFrom(text)).toBe(title);
  });

  it("keeps something readable even when every word is a filler", () => {
    expect(titleFrom("it is that it is that it is that it is")).toBe("It is that…");
  });
});
