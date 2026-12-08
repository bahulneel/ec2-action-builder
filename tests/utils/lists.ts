import { expect } from "chai";
import { parseCommaSeparatedList } from "../../src/utils/lists";

describe("parseCommaSeparatedList", () => {
  it("returns a single trimmed token", () => {
    expect(parseCommaSeparatedList("c5.large")).to.deep.equal(["c5.large"]);
  });

  it("splits, trims, and drops empty segments", () => {
    expect(parseCommaSeparatedList(" c5.large , m5.large,  ")).to.deep.equal([
      "c5.large",
      "m5.large",
    ]);
  });
});