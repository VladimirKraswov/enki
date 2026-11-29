import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import GeneratedImages from "../src/components/GeneratedImages";

it("reserves each image's aspect ratio before a PNG is requested", () => {
  const html = renderToStaticMarkup(createElement(GeneratedImages, { result: {
    enkiImages: 1, status: "completed", images: [
      { name: "image-01.png", url: "file:///example/image-01.png", width: 768, height: 512 },
      { name: "image-02.png", url: "file:///example/image-02.png" },
    ],
  } }));
  expect(html).toContain("aspect-ratio:768 / 512");
  expect(html).toContain("aspect-ratio:1 / 1");
  expect(html).toContain("Открыть image-01.png");
  expect(html).not.toContain("<img");
});
