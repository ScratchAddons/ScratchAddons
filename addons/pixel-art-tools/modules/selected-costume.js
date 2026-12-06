export const COSTUME_LIST_SELECTOR = "[class*='selector_list-area_']";

export function getSelectedCostume(target) {
  // The VM tracks the costume shown on stage, which scripts can change
  // independently of the costume selected in the paint editor.
  const number = document.querySelector(
    `${COSTUME_LIST_SELECTOR} [class*='sprite-selector-item_is-selected_'] [class*='sprite-selector-item_number_']`
  );
  const index = Number(number?.textContent) - 1;
  return target?.sprite?.costumes?.[index] ?? null;
}
