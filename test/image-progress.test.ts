// @vitest-environment jsdom
// Image generation must look alive: a skeleton while running, a real step/percent
// line only when the service reports numbers (never invented).
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { ImageProgress, imageTool } from "../src/components/ImageProgress";

it("recognises image tools", () => {
  expect(imageTool("generate_image")).toBe(true);
  expect(imageTool("edit_image")).toBe(true);
  expect(imageTool("image_status")).toBe(true);
  expect(imageTool("bash")).toBe(false);
});

it("shows a skeleton for a running generation", () => {
  const html = renderToStaticMarkup(createElement(ImageProgress, { state: { status: "running" }, tool: "generate_image" }));
  expect(html).toContain("Генерация изображения…");
  expect(html).toContain("image-progress-skeleton");
});

it("shows real progress numbers and never invents a clock", () => {
  const html = renderToStaticMarkup(createElement(ImageProgress, {
    state: { status: "completed", output: JSON.stringify({ progress: { phase: "sampling", step: 6, steps: 8, percent: 75 } }) },
    tool: "image_status",
  }));
  expect(html).toContain("шаг 6 из 8");
  expect(html).toContain("75%");
  expect(html).toContain("sampling");
  // A state with no progress fields renders nothing.
  const blank = renderToStaticMarkup(createElement(ImageProgress, { state: { status: "completed", output: "{}" }, tool: "image_status" }));
  expect(blank).toBe("");
});

it("shows a skeleton for Code Mode drawing while it runs", () => {
  const html = renderToStaticMarkup(createElement(ImageProgress, {
    state: { status: "running", input: { code: 'return await $.image.draw("x")' } },
    tool: "code_execute",
  }));
  expect(html).toContain("Генерация изображения…");
});

it("shows the measured ETA from the service and never a guessed one", () => {
  const withEta = renderToStaticMarkup(createElement(ImageProgress, {
    state: { status: "running", output: JSON.stringify({ progress: { phase: "sampling", step: 3, steps: 8, percent: 38, eta_seconds: 21 } }) },
    tool: "image_status",
  }));
  expect(withEta).toContain("шаг 3 из 8");
  expect(withEta).toContain("~21 с");
  // Minutes for long runs.
  const long = renderToStaticMarkup(createElement(ImageProgress, {
    state: { status: "running", output: JSON.stringify({ progress: { phase: "sampling", step: 1, steps: 8, percent: 12, eta_seconds: 300 } }) },
    tool: "image_status",
  }));
  expect(long).toContain("~5 мин");
  // Zero or a non-number is not an ETA: no clock is invented.
  const none = renderToStaticMarkup(createElement(ImageProgress, {
    state: { status: "running", output: JSON.stringify({ progress: { phase: "sampling", step: 2, steps: 8, percent: 25, eta_seconds: 0 } }) },
    tool: "image_status",
  }));
  expect(none).not.toContain("~");
});
