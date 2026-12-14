// The backend's folder rule (router.ValidFolder), checked here too so the field says what is wrong before Save.
// A copy of the rule, not a second source: the backend still refuses anything it does not accept.
const FOLDER_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;

export const isValidSubfolder = (text: string): boolean => FOLDER_PATTERN.test(text);
