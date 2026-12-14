import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import GeneratedImages from "../src/components/GeneratedImages";

import { correctionPair, type ImageResult } from '../src/images/results';

it('only enables an animation player for matching bounded sheet dimensions',()=>{
  const result:ImageResult={enkiImages:1,status:'completed',images:[{name:'image-01.png',url:'file:///sample',width:768,height:96,clip:{motion:'run',frames:8,size:96,fps:12,loop:true,anchor:[48,88],warnings:['Проверьте стык']}}]};
  const view=()=>renderToStaticMarkup(createElement(GeneratedImages,{result}));
  expect(view()).toContain('Следующий кадр');expect(view()).toContain('Проверьте стык');
  result.images[0].width=300;expect(view()).not.toContain('Следующий кадр');
  result.images[0].matte={warning:'Нет прозрачного фона'};expect(view()).toContain('Нет прозрачного фона');
});

it('compares only a linked correction and keeps the model note plain text',()=>{
  const id='01234567-1234-1234-1234-123456789abc';
  const first: ImageResult = {enkiImages:1,status:'completed',images:[{name:'image-01.png',url:`file:///tmp/.enki/generated-images/${id}/image-01.png`}],review:{attempt:1,images_supplied:1}};
  const second = {...first,images:[{name:'image-01.png',url:'file:///other'}],review:{attempt:2,images_supplied:1,previous_id:id,correction_reason:'<b>Лишний предмет</b>'}};
  expect(correctionPair([first,second])).toBe(true);
  expect(correctionPair([second,first])).toBe(false);
  expect(correctionPair([first,{...second,review:{...second.review,previous_id:'other'}}])).toBe(false);
  const html=renderToStaticMarkup(createElement(GeneratedImages,{result:first,revision:second}));
  expect(html).toContain('Сравнение версий'); expect(html).toContain('&lt;b&gt;Лишний предмет');
  expect(html).toContain('После правки'); expect(html).not.toContain('Проверено');
});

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
