# Fonts and text formatting in costume editor

The addon extends Scratch's vector Text tool. The font picker previews a face on the canvas when you pause over a row. Click to select a face, then click outside or double-click the row to apply it. Escape restores the previous font. The toolbar also offers weight, alignment, and a live line-spacing slider.

## Saving and reopening

Google Fonts text remains editable in the costume editor. The costume SVG contains vector outlines and the text and style information needed to restore the text. The outline stays intact if a face can't be loaded, the individual letters have been reshaped, or a visible stroke can't be reproduced as editable text. If a loaded font can't outline the text, the toolbar warns that Scratch will save it in Sans Serif. The SVG also keeps the original face information in this case.

## Font data

The addon ships a catalogue of family names, available faces, preview URLs, and selected tag scores. It fetches small menu previews as needed and downloads a full font face when needed to preview, apply, or restore it. Font requests use face URLs and omit credentials. The font files are supplied by Google Fonts.

Run `node tools/generate-paint-font-catalogue.mjs` from the repository root to regenerate the catalogue with Node 22 or later. The script pins the [Expo font directory snapshot](https://github.com/expo/google-fonts/tree/089d126bd25ffe60d60323be2dec0e2532831780) and the [Google Fonts tag data](https://github.com/google/fonts/blob/1179807583d55291a13604e30b6affd988d08bb4/tags/all/families.csv). The generated file includes the Expo MIT notice. The [library list](../../libraries/README.md) records the pinned OpenType.js fork.

## Testing

Run these commands from the root of a clean checkout with Node 22 or later. The explicit prefix keeps the test dependencies in that checkout, even if it is nested inside another npm project.

```sh
npm install --prefix . --no-save --package-lock=false vitest@4.1.8 jsdom@25.0.1
npx --prefix . vitest run tests/paint-text-style
node --test tests/opentype-class-chaining.test.mjs
```

In Scratch, try editing and reopening an outlined costume in both the default and compact editor. Check keyboard activation, hover and Escape, and the fallback warning by applying Bangers to Latin text and then typing characters the font lacks.
