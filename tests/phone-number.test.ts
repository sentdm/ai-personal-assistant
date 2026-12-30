import { expect, it } from "vitest";
import { readable, toE164 } from "@/components/phone-number";

it.each([
  ["(212) 555-0104", "+12125550104"],
  ["212.555.0104", "+12125550104"],
  ["1 212 555 0104", "+12125550104"],
  ["+44 20 7946 0958", "+442079460958"],
  ["555-0104", "5550104"],
])("reads %j as %j", (typed, number) => {
  expect(toE164(typed)).toBe(number);
});

it("shows a US number the way people read it", () => {
  expect(readable("+12125550104")).toBe("(212) 555-0104");
  expect(readable("+442079460958")).toBe("+442079460958");
});
