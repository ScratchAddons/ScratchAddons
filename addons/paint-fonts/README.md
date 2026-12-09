# Costume fonts & text styles

Use Google Fonts and format editable text in Scratch's vector costume editor.

## Get started

1. Enable **Costume fonts & text styles** in Scratch Addons settings.
2. In Scratch, open **Costumes**, choose a vector costume, and select the **Text** tool.
3. Click the canvas to add text, or double-click existing text to edit it.

## Format text

Use the toolbar to set the font and weight, align lines left, centre, or right, and adjust line spacing. The line-spacing slider previews the change while you drag. The percentage is the distance between baselines relative to the font size.

The toolbar offers **Bold** or a weight menu, depending on the font. Use the **Font style** menu at the bottom of the picker for available italic faces.

![The costume Text tool with Montserrat Semibold, centre alignment, and the line-spacing slider set to 145%.](../../.github/docs/paint-fonts/formatting.png)

## Find and preview fonts

Open the font dropdown for **Your fonts** and **Scratch fonts**. Your list includes fonts you've starred or used recently, as well as fonts used in the current project. When **Your fonts** is empty, the link under it opens the full catalogue. Select **More fonts** to open the catalogue at any time. If the quick list has no matches, select **Search all fonts** to continue with the same query.

![The quick font list showing the exploration link under Your fonts and Scratch's built-in fonts.](../../.github/docs/paint-fonts/quick-list.png)

In the full catalogue, select tags to narrow the results. Pause over a font to preview it on the canvas. Moving away from the row returns to your selection. Click a row to select it, then click outside the picker or double-click the row to apply it. Press **Escape** to close the picker and return to the previously applied font.

![The font picker filtered by Chunky and Playful, with Cherry Bomb One previewed on the costume.](../../.github/docs/paint-fonts/browse-tags.png)

- In the search field, use **Up** and **Down** to move through results and **Enter** to select a font.
- Use the star beside a font or in the preview panel to add or remove it from your favourites. Use the **×** on a recent row to remove it from your recent list.
- Select **Similar** in the preview panel to find fonts like the one you selected. Use **Back to results** to return to your search and filters.
- Drag the handle beside the search field to move the picker and the bottom edge to change its height. The picker remembers its position and height.

## Saving and reopening

Save the project as usual. Scratch stores Google Fonts lettering as vector outlines, so anyone can see it in Scratch. With the addon enabled, reopen the project and use the **Text** tool to edit the lettering again.

A normal save in stock Scratch can preserve editability for later. Moving the lettering as a whole is fine. The addon keeps reshaped letters and strokes it can't reproduce faithfully as vector artwork. Converting the costume to bitmap removes the editable text information.

If the addon can't download a font when reopening, the outlines stay visible. If a selected font can't outline the text you've entered, the toolbar warns that Scratch will save that text in **Sans Serif**.

## Maintainers

### Font data

The addon ships a catalogue of family names, available faces, preview URLs, and selected tag scores. It fetches small menu previews as needed and downloads a full font face when needed to preview, apply, or restore it. Font requests use face URLs and omit credentials. The font files are supplied by Google Fonts.

Run `node tools/generate-paint-font-catalogue.mjs` from the repository root to regenerate the catalogue with Node 22 or later. The script pins the [Expo font directory snapshot](https://github.com/expo/google-fonts/tree/089d126bd25ffe60d60323be2dec0e2532831780) and the [Google Fonts tag data](https://github.com/google/fonts/blob/1179807583d55291a13604e30b6affd988d08bb4/tags/all/families.csv). The generated file includes the Expo MIT notice. The [library list](../../libraries/README.md) records the pinned OpenType.js fork.

### Testing

Run the addon and OpenType.js regression tests together from the root of a clean checkout with Node 22 or later. The explicit prefix keeps the test dependencies in that checkout, even if it is nested inside another npm project.

```sh
npm install --prefix . --no-save --package-lock=false vitest@4.1.8 jsdom@25.0.1
npx --prefix . vitest run tests/paint-fonts
```

For browser testing, use a disposable vector costume with two lines of text:

1. In Chrome and Firefox, choose a Google font with several weights. Change the weight, alignment, and line spacing. Check Undo and Redo after typing and aligning.
2. Try the picker with keyboard controls, including Space and Escape. Check hover, a narrow window, and dark compact mode.
3. Save the costume, edit and resave it in stock Scratch, then reopen it with the addon. Verify that the text can be edited again and that the SVG remains cropped to the artwork. Include a scaled label with a visible outline to check stroke width across saves.
4. Apply Bangers to Latin text, then type characters it lacks to check the Sans Serif fallback warning.
