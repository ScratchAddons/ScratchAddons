"use strict";

// Everything we store in a vanilla SB3 uses this prefix, so we can recognise
// it again on load and never collide with user vars
// surely nobody types "SA::CR::" by hand
const PREFIX = "SA::CR::";

const STACK_NAME = PREFIX + "stack";
const STACK_ID = STACK_NAME;

const TEMP_PREFIX = PREFIX + "tmp::";

const ADDON_RETURN = "addon_return";

export default { PREFIX, STACK_NAME, STACK_ID, TEMP_PREFIX, ADDON_RETURN };
