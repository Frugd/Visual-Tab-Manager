(() => {
  const modifierKeys = new Set(["Control", "Alt", "Shift", "Meta"]);
  const navigation = new Set([
    "Comma", "Period", "Home", "End", "PageUp", "PageDown", "Space", "Insert", "Delete", "Up", "Down", "Left", "Right"
  ]);
  const mediaCodes = new Map([
    ["MediaTrackNext", "MediaNextTrack"],
    ["MediaTrackPrevious", "MediaPrevTrack"],
    ["MediaPlayPause", "MediaPlayPause"],
    ["MediaStop", "MediaStop"]
  ]);
  const mediaKeys = new Set(mediaCodes.values());
  const modifierOrder = ["Ctrl", "MacCtrl", "Alt", "Command", "Meta", "Shift"];
  const nativeModifiers = new Set(modifierOrder.filter(key => key !== "Meta"));
  const token = /^[A-Za-z0-9]{1,64}$/;

  function combine(key, modifiers) {
    if (!token.test(key || "") || modifiers.length > 4 || modifiers.includes(key)) return null;
    const parts = [...modifiers, key];
    if (modifierOrder.includes(key)) parts.sort((a, b) => modifierOrder.indexOf(a) - modifierOrder.indexOf(b));
    return parts.join("+");
  }

  function fromEvent(event, isMac) {
    if (event.isComposing || event.getModifierState?.("AltGraph")) return null;
    if (["Unidentified", "Process", "Dead"].includes(event.key)) return null;
    const modifiers = [];
    if (event.ctrlKey) modifiers.push(isMac ? "MacCtrl" : "Ctrl");
    if (event.altKey) modifiers.push("Alt");
    if (event.metaKey) modifiers.push(isMac ? "Command" : "Meta");
    if (event.shiftKey) modifiers.push("Shift");
    if (modifierKeys.has(event.key)) return modifiers.join("+") || null;

    let key = event.code;
    if (!key || key === "Unidentified") {
      if (event.key === " ") key = "Space";
      else if (/^[a-z]$/i.test(event.key)) key = event.key.toUpperCase();
      else key = event.key;
    }
    if (/^Key[A-Z]$/.test(key)) key = key.slice(3);
    else if (/^Digit[0-9]$/.test(key)) key = key.slice(5);
    else if (/^Arrow(Up|Down|Left|Right)$/.test(key)) key = key.slice(5);
    return combine(mediaCodes.get(key) || key, modifiers);
  }

  function isNative(shortcut) {
    const modifiers = shortcut.split("+");
    const key = modifiers.pop();
    if (mediaKeys.has(key)) return modifiers.length === 0;
    if (modifiers.length > 2 || modifiers.some(value => !nativeModifiers.has(value))) return false;
    if (/^F(?:[1-9]|1[0-9])$/.test(key)) return true;
    return (/^[A-Z0-9]$/.test(key) || navigation.has(key)) &&
      modifiers.some(value => value !== "Shift");
  }

  globalThis.VTM_AREA_SHORTCUT = { modifierKeys, navigation, mediaKeys, fromEvent, combine, isNative };
})();
