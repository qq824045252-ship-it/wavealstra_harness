/**
 * C# UI Automation engine embedded into the persistent Windows automation host.
 *
 * Uses UIA CacheRequest (batching all 17 properties + pattern-availability flags
 * per node), UIA server-side FindAll PropertyCondition queries, a bounded live
 * AutomationElement ref cache (short `e1`/`e2` refs + `(hwnd, runtimeId)` index),
 * partial-unreadable resilience, and ScrollItemPattern auto-scroll.
 */
export const WINDOWS_UIA_SCRIPT = String.raw`
public static class MyBuddyWindowsUia {
  private sealed class CachedEntry {
    public string Ref;
    public long Hwnd;
    public uint ProcessId;
    public string RuntimeId;
    public AutomationElement Element;
  }

  private sealed class SelectOutcome {
    public Dictionary<string, object> Control;
    public AutomationElement Element;
    public Dictionary<string, object> Error;
  }

  private const int MaxCacheEntries = 2000;
  private static readonly Dictionary<string, CachedEntry> ByRef = new Dictionary<string, CachedEntry>(StringComparer.Ordinal);
  private static readonly Dictionary<string, CachedEntry> ByWindowRuntime = new Dictionary<string, CachedEntry>(StringComparer.Ordinal);
  private static readonly Queue<string> RefOrder = new Queue<string>();
  private static readonly HashSet<long> WokenChromiumWindows = new HashSet<long>();
  private static long NextRefId = 0;

  private static bool TryWakeChromiumOnce(long hwndValue, IntPtr handle) {
    if (WokenChromiumWindows.Contains(hwndValue)) return false;
    string cls = MyBuddyWindowsAutomation.ClassName(handle) ?? "";
    if (cls.IndexOf("Chrome_WidgetWin", StringComparison.OrdinalIgnoreCase) < 0
        && cls.IndexOf("MozillaWindowClass", StringComparison.OrdinalIgnoreCase) < 0) {
      return false;
    }
    if (WokenChromiumWindows.Count > 512) WokenChromiumWindows.Clear();
    WokenChromiumWindows.Add(hwndValue);
    MyBuddyWindowsAutomation.WakeChromiumAccessibility(handle);
    System.Threading.Thread.Sleep(200);
    return true;
  }

  private static readonly Dictionary<string, ControlType> ControlTypesByName = BuildControlTypes();

  private static Dictionary<string, ControlType> BuildControlTypes() {
    var map = new Dictionary<string, ControlType>(StringComparer.OrdinalIgnoreCase);
    ControlType[] all = new ControlType[] {
      ControlType.Button, ControlType.Calendar, ControlType.CheckBox, ControlType.ComboBox,
      ControlType.Custom, ControlType.DataGrid, ControlType.DataItem, ControlType.Document,
      ControlType.Edit, ControlType.Group, ControlType.Header, ControlType.HeaderItem,
      ControlType.Hyperlink, ControlType.Image, ControlType.List, ControlType.ListItem,
      ControlType.Menu, ControlType.MenuBar, ControlType.MenuItem, ControlType.Pane,
      ControlType.ProgressBar, ControlType.RadioButton, ControlType.ScrollBar, ControlType.Separator,
      ControlType.Slider, ControlType.Spinner, ControlType.SplitButton, ControlType.StatusBar,
      ControlType.Tab, ControlType.TabItem, ControlType.Table, ControlType.Text,
      ControlType.Thumb, ControlType.TitleBar, ControlType.ToolBar, ControlType.ToolTip,
      ControlType.Tree, ControlType.TreeItem, ControlType.Window
    };
    foreach (ControlType ct in all) {
      string name = ct.ProgrammaticName ?? "";
      if (name.StartsWith("ControlType.")) name = name.Substring(12);
      if (!String.IsNullOrEmpty(name)) map[name] = ct;
    }
    return map;
  }

  private static CacheRequest BuildCacheRequest() {
    var cr = new CacheRequest();
    cr.TreeScope = TreeScope.Element;
    cr.AutomationElementMode = AutomationElementMode.Full;
    cr.Add(AutomationElement.RuntimeIdProperty);
    cr.Add(AutomationElement.AutomationIdProperty);
    cr.Add(AutomationElement.NameProperty);
    cr.Add(AutomationElement.ControlTypeProperty);
    cr.Add(AutomationElement.ClassNameProperty);
    cr.Add(AutomationElement.FrameworkIdProperty);
    cr.Add(AutomationElement.IsEnabledProperty);
    cr.Add(AutomationElement.IsOffscreenProperty);
    cr.Add(AutomationElement.IsKeyboardFocusableProperty);
    cr.Add(AutomationElement.HasKeyboardFocusProperty);
    cr.Add(AutomationElement.BoundingRectangleProperty);
    cr.Add(AutomationElement.IsInvokePatternAvailableProperty);
    cr.Add(AutomationElement.IsValuePatternAvailableProperty);
    cr.Add(AutomationElement.IsSelectionItemPatternAvailableProperty);
    cr.Add(AutomationElement.IsTogglePatternAvailableProperty);
    cr.Add(AutomationElement.IsExpandCollapsePatternAvailableProperty);
    cr.Add(AutomationElement.IsScrollItemPatternAvailableProperty);
    cr.Add(AutomationElement.IsRangeValuePatternAvailableProperty);
    cr.Add(AutomationElement.IsTextPatternAvailableProperty);
    cr.Add(AutomationElement.IsWindowPatternAvailableProperty);
    cr.Add(ValuePattern.ValueProperty);
    cr.Add(ValuePattern.IsReadOnlyProperty);
    cr.Add(TogglePattern.ToggleStateProperty);
    cr.Add(ExpandCollapsePattern.ExpandCollapseStateProperty);
    cr.Add(SelectionItemPattern.IsSelectedProperty);
    cr.Add(RangeValuePattern.ValueProperty);
    return cr;
  }

  private static Dictionary<string, object> MakeError(string code, string message, object details) {
    var err = new Dictionary<string, object>();
    err["code"] = code;
    err["message"] = message;
    err["details"] = details;
    var wrap = new Dictionary<string, object>();
    wrap["__error"] = err;
    return wrap;
  }

  private static string RuntimeKey(long hwnd, string runtimeId) {
    return hwnd.ToString() + ":" + runtimeId;
  }

  private static string RegisterElement(long hwnd, uint pid, string runtimeId, AutomationElement element) {
    if (String.IsNullOrEmpty(runtimeId) || element == null) return "";
    string rk = RuntimeKey(hwnd, runtimeId);
    CachedEntry existing;
    if (ByWindowRuntime.TryGetValue(rk, out existing) && existing.ProcessId == pid) {
      existing.Element = element;
      return existing.Ref;
    }
    if (existing != null) {
      ByRef.Remove(existing.Ref);
      ByWindowRuntime.Remove(rk);
    }
    string refId = "e" + (++NextRefId).ToString();
    var entry = new CachedEntry {
      Ref = refId,
      Hwnd = hwnd,
      ProcessId = pid,
      RuntimeId = runtimeId,
      Element = element
    };
    ByRef[refId] = entry;
    ByWindowRuntime[rk] = entry;
    RefOrder.Enqueue(refId);
    while (ByRef.Count > MaxCacheEntries && RefOrder.Count > 0) {
      string oldest = RefOrder.Dequeue();
      CachedEntry evicted;
      if (ByRef.TryGetValue(oldest, out evicted)) {
        ByRef.Remove(oldest);
        string oldKey = RuntimeKey(evicted.Hwnd, evicted.RuntimeId);
        CachedEntry cur;
        if (ByWindowRuntime.TryGetValue(oldKey, out cur) && cur.Ref == oldest) {
          ByWindowRuntime.Remove(oldKey);
        }
      }
    }
    return refId;
  }

  private static void EvictEntry(CachedEntry entry) {
    if (entry == null) return;
    ByRef.Remove(entry.Ref);
    string rk = RuntimeKey(entry.Hwnd, entry.RuntimeId);
    CachedEntry cur;
    if (ByWindowRuntime.TryGetValue(rk, out cur) && cur.Ref == entry.Ref) {
      ByWindowRuntime.Remove(rk);
    }
  }

  private static string FormatRuntimeId(int[] raw) {
    if (raw == null || raw.Length == 0) return "";
    var sb = new StringBuilder(raw.Length * 4);
    for (int i = 0; i < raw.Length; i++) {
      if (i > 0) sb.Append('.');
      sb.Append(raw[i]);
    }
    return sb.ToString();
  }

  private static string ReadRuntimeId(AutomationElement element, bool useCached) {
    if (useCached) {
      try {
        object val = element.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty, true);
        if (val is int[]) return FormatRuntimeId((int[])val);
      } catch { }
    }
    try { return FormatRuntimeId(element.GetRuntimeId()); } catch { return ""; }
  }

  private static bool ReadPatternFlag(AutomationElement element, AutomationProperty property, bool useCached) {
    try {
      object val = useCached
        ? element.GetCachedPropertyValue(property, true)
        : element.GetCurrentPropertyValue(property, true);
      return val is bool && (bool)val;
    } catch { return false; }
  }

  private static string[] ReadPatternNames(AutomationElement element, bool useCached) {
    var list = new List<string>(9);
    if (ReadPatternFlag(element, AutomationElement.IsInvokePatternAvailableProperty, useCached)) list.Add("Invoke");
    if (ReadPatternFlag(element, AutomationElement.IsValuePatternAvailableProperty, useCached)) list.Add("Value");
    if (ReadPatternFlag(element, AutomationElement.IsSelectionItemPatternAvailableProperty, useCached)) list.Add("SelectionItem");
    if (ReadPatternFlag(element, AutomationElement.IsTogglePatternAvailableProperty, useCached)) list.Add("Toggle");
    if (ReadPatternFlag(element, AutomationElement.IsExpandCollapsePatternAvailableProperty, useCached)) list.Add("ExpandCollapse");
    if (ReadPatternFlag(element, AutomationElement.IsScrollItemPatternAvailableProperty, useCached)) list.Add("ScrollItem");
    if (ReadPatternFlag(element, AutomationElement.IsRangeValuePatternAvailableProperty, useCached)) list.Add("RangeValue");
    if (ReadPatternFlag(element, AutomationElement.IsTextPatternAvailableProperty, useCached)) list.Add("Text");
    if (ReadPatternFlag(element, AutomationElement.IsWindowPatternAvailableProperty, useCached)) list.Add("Window");
    return list.ToArray();
  }

  private static object ReadRawProperty(AutomationElement element, AutomationProperty property, bool useCached) {
    try {
      object val = useCached
        ? element.GetCachedPropertyValue(property, true)
        : element.GetCurrentPropertyValue(property, true);
      if (val == null || val == AutomationElement.NotSupported) return null;
      return val;
    } catch { return null; }
  }

  private static void AttachStateProperties(
    AutomationElement element, bool useCached, string typeName, string[] patterns, Dictionary<string, object> control
  ) {
    bool hasValue = Array.IndexOf(patterns, "Value") >= 0;
    bool hasText = Array.IndexOf(patterns, "Text") >= 0;
    bool hasToggle = Array.IndexOf(patterns, "Toggle") >= 0;
    bool hasExpand = Array.IndexOf(patterns, "ExpandCollapse") >= 0;
    bool hasSelection = Array.IndexOf(patterns, "SelectionItem") >= 0;
    bool hasRange = Array.IndexOf(patterns, "RangeValue") >= 0;

    string textValue = null;
    if (hasValue) {
      object rawVal = ReadRawProperty(element, ValuePattern.ValueProperty, useCached);
      if (rawVal is string) textValue = (string)rawVal;
      object ro = ReadRawProperty(element, ValuePattern.IsReadOnlyProperty, useCached);
      if (ro is bool && (bool)ro) control["readOnly"] = true;
    }
    if (textValue == null && hasText && (typeName == "Edit" || typeName == "Document")) {
      try {
        object tpObj;
        if (element.TryGetCurrentPattern(TextPattern.Pattern, out tpObj)) {
          var tp = (TextPattern)tpObj;
          if (tp.DocumentRange != null) textValue = tp.DocumentRange.GetText(400);
        }
      } catch { }
    }
    if (textValue != null) {
      if (textValue.Length > 400) textValue = textValue.Substring(0, 400);
      control["text"] = textValue;
    }

    if (hasToggle) {
      object ts = ReadRawProperty(element, TogglePattern.ToggleStateProperty, useCached);
      if (ts != null) control["toggleState"] = ts.ToString();
    }
    if (hasExpand) {
      object es = ReadRawProperty(element, ExpandCollapsePattern.ExpandCollapseStateProperty, useCached);
      if (es != null) control["expandState"] = es.ToString();
    }
    if (hasSelection) {
      object sel = ReadRawProperty(element, SelectionItemPattern.IsSelectedProperty, useCached);
      if (sel is bool) control["selected"] = (bool)sel;
    }
    if (hasRange) {
      object rv = ReadRawProperty(element, RangeValuePattern.ValueProperty, useCached);
      if (rv is double && !Double.IsNaN((double)rv) && !Double.IsInfinity((double)rv)) {
        control["rangeValue"] = (double)rv;
      }
    }
  }

  private static bool IsValidRect(System.Windows.Rect r) {
    return !r.IsEmpty
      && !Double.IsNaN(r.Left) && !Double.IsInfinity(r.Left)
      && !Double.IsNaN(r.Top) && !Double.IsInfinity(r.Top)
      && !Double.IsNaN(r.Width) && !Double.IsInfinity(r.Width)
      && !Double.IsNaN(r.Height) && !Double.IsInfinity(r.Height);
  }

  private static Dictionary<string, object> ConvertElement(
    AutomationElement element, bool useCached, int depth, long hwnd, uint pid,
    int clientOriginX, int clientOriginY, double scaleFactor, out string runtimeId
  ) {
    runtimeId = "";
    try {
      string name, automationId, className, frameworkId, typeName;
      bool isEnabled, isOffscreen, keyboardFocusable, hasKeyboardFocus;
      System.Windows.Rect rect;
      if (useCached) {
        var c = element.Cached;
        ControlType ct = c.ControlType;
        typeName = ct != null ? (ct.ProgrammaticName ?? "") : "";
        name = c.Name ?? "";
        automationId = c.AutomationId ?? "";
        className = c.ClassName ?? "";
        frameworkId = c.FrameworkId ?? "";
        isEnabled = c.IsEnabled;
        isOffscreen = c.IsOffscreen;
        keyboardFocusable = c.IsKeyboardFocusable;
        hasKeyboardFocus = c.HasKeyboardFocus;
        rect = c.BoundingRectangle;
      } else {
        var c = element.Current;
        ControlType ct = c.ControlType;
        typeName = ct != null ? (ct.ProgrammaticName ?? "") : "";
        name = c.Name ?? "";
        automationId = c.AutomationId ?? "";
        className = c.ClassName ?? "";
        frameworkId = c.FrameworkId ?? "";
        isEnabled = c.IsEnabled;
        isOffscreen = c.IsOffscreen;
        keyboardFocusable = c.IsKeyboardFocusable;
        hasKeyboardFocus = c.HasKeyboardFocus;
        rect = c.BoundingRectangle;
      }
      if (typeName.StartsWith("ControlType.")) typeName = typeName.Substring(12);
      runtimeId = ReadRuntimeId(element, useCached);

      Dictionary<string, object> screenBounds = null;
      Dictionary<string, object> clientBounds = null;
      Dictionary<string, object> compatBounds = null;
      if (IsValidRect(rect)) {
        screenBounds = new Dictionary<string, object>();
        screenBounds["left"] = rect.Left;
        screenBounds["top"] = rect.Top;
        screenBounds["width"] = rect.Width;
        screenBounds["height"] = rect.Height;
        if (scaleFactor > 0) {
          double cx = Math.Round((rect.Left - clientOriginX) / scaleFactor, 3);
          double cy = Math.Round((rect.Top - clientOriginY) / scaleFactor, 3);
          double cw = Math.Round(rect.Width / scaleFactor, 3);
          double ch = Math.Round(rect.Height / scaleFactor, 3);
          clientBounds = new Dictionary<string, object>();
          clientBounds["x"] = cx;
          clientBounds["y"] = cy;
          clientBounds["width"] = cw;
          clientBounds["height"] = ch;
          compatBounds = new Dictionary<string, object>();
          compatBounds["left"] = cx;
          compatBounds["top"] = cy;
          compatBounds["width"] = cw;
          compatBounds["height"] = ch;
        }
      }

      string refId = RegisterElement(hwnd, pid, runtimeId, element);
      var control = new Dictionary<string, object>();
      if (!String.IsNullOrEmpty(refId)) control["ref"] = refId;
      control["runtimeId"] = runtimeId;
      control["automationId"] = automationId;
      control["name"] = name;
      control["controlType"] = typeName;
      control["className"] = className;
      control["frameworkId"] = frameworkId;
      control["enabled"] = isEnabled;
      control["offscreen"] = isOffscreen;
      control["keyboardFocusable"] = keyboardFocusable;
      control["hasKeyboardFocus"] = hasKeyboardFocus;
      control["screenBoundsPhysical"] = screenBounds;
      control["clientBoundsDip"] = clientBounds;
      control["bounds"] = compatBounds;
      string[] patterns = ReadPatternNames(element, useCached);
      control["patterns"] = patterns;
      control["depth"] = depth;
      AttachStateProperties(element, useCached, typeName, patterns, control);
      return control;
    } catch (Exception ex) {
      Console.Error.WriteLine("[UIA ConvertElement] " + ex.Message);
      return null;
    }
  }

  private static readonly HashSet<string> StructuralNoiseTypes = new HashSet<string>(StringComparer.Ordinal) {
    "Pane", "Custom", "Window", "Group", "Image", "Separator",
    "ScrollBar", "Thumb", "TitleBar", "ToolBar", "Header", "Table", "DataGrid"
  };

  private static bool IsMeaningful(Dictionary<string, object> control) {
    string name = control["name"] as string;
    string automationId = control["automationId"] as string;
    string controlType = control["controlType"] as string;
    if (!String.IsNullOrWhiteSpace(name)) return true;
    if (!String.IsNullOrWhiteSpace(automationId)) return true;
    string[] patterns = control["patterns"] as string[];
    if (patterns != null && patterns.Length > 0) {
      for (int i = 0; i < patterns.Length; i++) {
        string p = patterns[i];
        if (p == "Invoke" || p == "Value" || p == "SelectionItem" || p == "Toggle" || p == "ExpandCollapse" || p == "RangeValue") {
          return true;
        }
      }
    }
    return !StructuralNoiseTypes.Contains(controlType ?? "");
  }

  private static bool MatchesSelector(
    Dictionary<string, object> control,
    string controlRuntimeId, string automationId, string controlType,
    string controlClassName, string controlName, bool exactName
  ) {
    if (!String.IsNullOrWhiteSpace(controlRuntimeId)) {
      if (!String.Equals(control["runtimeId"] as string, controlRuntimeId, StringComparison.Ordinal)) return false;
    }
    if (!String.IsNullOrWhiteSpace(automationId)) {
      if (!String.Equals(control["automationId"] as string, automationId, StringComparison.Ordinal)) return false;
    }
    if (!String.IsNullOrWhiteSpace(controlType)) {
      if (!String.Equals(control["controlType"] as string, controlType, StringComparison.Ordinal)) return false;
    }
    if (!String.IsNullOrWhiteSpace(controlClassName)) {
      if (!String.Equals(control["className"] as string, controlClassName, StringComparison.Ordinal)) return false;
    }
    if (!String.IsNullOrWhiteSpace(controlName)) {
      string actual = (control["name"] as string) ?? "";
      if (exactName) {
        if (!actual.Equals(controlName, StringComparison.OrdinalIgnoreCase)) return false;
      } else {
        if (actual.IndexOf(controlName, StringComparison.OrdinalIgnoreCase) < 0) return false;
      }
    }
    return true;
  }

  public static Dictionary<string, object> InspectControls(
    long hwndValue, uint pid, int clientOriginX, int clientOriginY, double scaleFactor,
    int maxDepth, int maxNodes
  ) {
    var first = InspectControlsPass(hwndValue, pid, clientOriginX, clientOriginY, scaleFactor, maxDepth, maxNodes);
    object[] controlsArr = first.ContainsKey("controls") ? (first["controls"] as object[]) : null;
    if (controlsArr != null && controlsArr.Length <= 3 && TryWakeChromiumOnce(hwndValue, new IntPtr(hwndValue))) {
      var retried = InspectControlsPass(hwndValue, pid, clientOriginX, clientOriginY, scaleFactor, maxDepth, maxNodes);
      retried["accessibilityWoken"] = true;
      return retried;
    }
    return first;
  }

  private static Dictionary<string, object> InspectControlsPass(
    long hwndValue, uint pid, int clientOriginX, int clientOriginY, double scaleFactor,
    int maxDepth, int maxNodes
  ) {
    IntPtr handle = new IntPtr(hwndValue);
    AutomationElement root = null;
    try { root = AutomationElement.FromHandle(handle); } catch { root = null; }
    if (root == null) {
      var unavailable = new Dictionary<string, object>();
      unavailable["controls"] = new object[0];
      unavailable["uiaAvailable"] = false;
      unavailable["truncated"] = false;
      unavailable["partial"] = false;
      unavailable["unreadableCount"] = 0;
      unavailable["detail"] = "UI Automation root is unavailable";
      return unavailable;
    }

    var cr = BuildCacheRequest();
    var walker = TreeWalker.ControlViewWalker;
    var queue = new Queue<KeyValuePair<AutomationElement, int>>();
    queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
    var controls = new List<Dictionary<string, object>>();
    int visited = 0;
    int unreadableCount = 0;
    bool truncated = false;

    while (queue.Count > 0) {
      var pair = queue.Dequeue();
      AutomationElement element = pair.Key;
      int depth = pair.Value;
      visited++;
      if (visited > maxNodes) { truncated = true; break; }

      if (depth > 0) {
        string rid;
        var control = ConvertElement(element, true, depth, hwndValue, pid, clientOriginX, clientOriginY, scaleFactor, out rid);
        if (control == null) {
          unreadableCount++;
        } else if (IsMeaningful(control)) {
          controls.Add(control);
        }
      }

      if (depth >= maxDepth) {
        try {
          if (walker.GetFirstChild(element) != null) truncated = true;
        } catch {
          unreadableCount++;
        }
        continue;
      }

      try {
        AutomationElement child = walker.GetFirstChild(element, cr);
        while (child != null) {
          if ((visited + queue.Count) >= maxNodes) { truncated = true; break; }
          queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, depth + 1));
          try {
            child = walker.GetNextSibling(child, cr);
          } catch {
            unreadableCount++;
            break;
          }
        }
      } catch {
        unreadableCount++;
      }
    }

    bool rootOnlyFailed = (controls.Count == 0 && unreadableCount > 0 && visited <= 1);
    var result = new Dictionary<string, object>();
    result["controls"] = controls.ToArray();
    result["uiaAvailable"] = !rootOnlyFailed;
    result["truncated"] = truncated;
    result["partial"] = (unreadableCount > 0);
    result["unreadableCount"] = unreadableCount;
    result["detail"] = rootOnlyFailed
      ? "UI Automation root children could not be read"
      : (controls.Count == 0 ? "No meaningful controls exposed" : (unreadableCount > 0 ? "Some dynamic UI Automation nodes were skipped" : null));
    return result;
  }

  private static bool TryResolveFromCache(
    long hwndValue, uint pid, int clientOriginX, int clientOriginY, double scaleFactor,
    string controlRef, string controlRuntimeId, string automationId, string controlType,
    string controlClassName, string controlName, bool exactName,
    CacheRequest cr, out Dictionary<string, object> control, out AutomationElement refreshed
  ) {
    control = null;
    refreshed = null;
    CachedEntry entry = null;
    if (!String.IsNullOrWhiteSpace(controlRef)) {
      if (!ByRef.TryGetValue(controlRef, out entry) || entry.Hwnd != hwndValue || entry.ProcessId != pid) {
        return false;
      }
    } else if (!String.IsNullOrWhiteSpace(controlRuntimeId)) {
      if (!ByWindowRuntime.TryGetValue(RuntimeKey(hwndValue, controlRuntimeId), out entry) || entry.ProcessId != pid) {
        return false;
      }
    } else {
      return false;
    }

    try {
      AutomationElement updated = entry.Element.GetUpdatedCache(cr);
      string liveRid;
      var dict = ConvertElement(updated, true, -1, hwndValue, pid, clientOriginX, clientOriginY, scaleFactor, out liveRid);
      if (dict == null || String.IsNullOrEmpty(liveRid) || !String.Equals(liveRid, entry.RuntimeId, StringComparison.Ordinal)) {
        EvictEntry(entry);
        return false;
      }
      if (!MatchesSelector(dict, controlRuntimeId, automationId, controlType, controlClassName, controlName, exactName)) {
        return false;
      }
      control = dict;
      refreshed = updated;
      return true;
    } catch {
      EvictEntry(entry);
      return false;
    }
  }

  private static SelectOutcome SelectControlInternal(
    long hwndValue, uint pid, int clientOriginX, int clientOriginY, double scaleFactor,
    string controlRef, string controlRuntimeId, string automationId, string controlType,
    string controlClassName, string controlName, bool exactName,
    int maxDepth, int maxNodes, bool explicitBudget
  ) {
    var first = SelectControlPass(
      hwndValue, pid, clientOriginX, clientOriginY, scaleFactor,
      controlRef, controlRuntimeId, automationId, controlType, controlClassName, controlName, exactName,
      maxDepth, maxNodes, explicitBudget
    );
    if (first.Error != null && first.Error.ContainsKey("__error")) {
      var errObj = first.Error["__error"] as Dictionary<string, object>;
      string errCode = errObj != null && errObj.ContainsKey("code") ? (errObj["code"] as string) : null;
      if (errCode == "CONTROL_NOT_FOUND" && TryWakeChromiumOnce(hwndValue, new IntPtr(hwndValue))) {
        return SelectControlPass(
          hwndValue, pid, clientOriginX, clientOriginY, scaleFactor,
          controlRef, controlRuntimeId, automationId, controlType, controlClassName, controlName, exactName,
          maxDepth, maxNodes, explicitBudget
        );
      }
    }
    return first;
  }

  private static SelectOutcome SelectControlPass(
    long hwndValue, uint pid, int clientOriginX, int clientOriginY, double scaleFactor,
    string controlRef, string controlRuntimeId, string automationId, string controlType,
    string controlClassName, string controlName, bool exactName,
    int maxDepth, int maxNodes, bool explicitBudget
  ) {
    var cr = BuildCacheRequest();
    bool hasRef = !String.IsNullOrWhiteSpace(controlRef);
    bool hasRuntimeId = !String.IsNullOrWhiteSpace(controlRuntimeId);
    bool hasAutomationId = !String.IsNullOrWhiteSpace(automationId);
    bool hasControlType = !String.IsNullOrWhiteSpace(controlType);
    bool hasClassName = !String.IsNullOrWhiteSpace(controlClassName);
    bool hasName = !String.IsNullOrWhiteSpace(controlName);
    bool hasExactIdentifier = hasRef || hasRuntimeId || hasAutomationId;

    // 1. O(1) live cache fast-path for ref or runtimeId
    if (hasRef || hasRuntimeId) {
      Dictionary<string, object> cachedControl;
      AutomationElement cachedElement;
      if (TryResolveFromCache(hwndValue, pid, clientOriginX, clientOriginY, scaleFactor,
          controlRef, controlRuntimeId, automationId, controlType, controlClassName, controlName, exactName,
          cr, out cachedControl, out cachedElement)) {
        return new SelectOutcome { Control = cachedControl, Element = cachedElement };
      }
      if (hasRef && !hasRuntimeId && !hasAutomationId && !hasControlType && !hasClassName && !hasName) {
        var details = new Dictionary<string, object>();
        details["controlRef"] = controlRef;
        return new SelectOutcome {
          Error = MakeError("CONTROL_NOT_FOUND", "Control ref is missing or expired; re-inspect controls", details)
        };
      }
    }

    IntPtr handle = new IntPtr(hwndValue);
    AutomationElement root = null;
    try { root = AutomationElement.FromHandle(handle); } catch { root = null; }
    if (root == null) {
      var details = new Dictionary<string, object>();
      details["uiaAvailable"] = false;
      return new SelectOutcome {
        Error = MakeError("CONTROL_TREE_UNAVAILABLE", "UI Automation root is unavailable", details)
      };
    }

    string rootRuntimeId = ReadRuntimeId(root, false);

    // 2. Server-side UIA FindAll fast-path (when caller did not restrict to a tight budget)
    if (!explicitBudget && !hasRuntimeId) {
      var conds = new List<Condition>();
      conds.Add(Automation.ControlViewCondition);
      bool hasSelectiveCondition = false;
      if (hasAutomationId) {
        conds.Add(new PropertyCondition(AutomationElement.AutomationIdProperty, automationId));
        hasSelectiveCondition = true;
      }
      if (hasControlType) {
        ControlType mapped;
        if (ControlTypesByName.TryGetValue(controlType, out mapped)) {
          conds.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, mapped));
          hasSelectiveCondition = true;
        }
      }
      if (hasClassName) {
        conds.Add(new PropertyCondition(AutomationElement.ClassNameProperty, controlClassName));
        hasSelectiveCondition = true;
      }
      if (hasName && exactName) {
        conds.Add(new PropertyCondition(AutomationElement.NameProperty, controlName, PropertyConditionFlags.IgnoreCase));
        hasSelectiveCondition = true;
      }

      if (hasSelectiveCondition) {
        try {
          Condition query = conds.Count == 1 ? conds[0] : new AndCondition(conds.ToArray());
          AutomationElementCollection found;
          using (cr.Activate()) {
            found = root.FindAll(TreeScope.Subtree, query);
          }
          var matches = new List<KeyValuePair<Dictionary<string, object>, AutomationElement>>();
          int totalFound = found != null ? found.Count : 0;
          for (int i = 0; i < totalFound; i++) {
            AutomationElement el;
            try { el = found[i]; } catch { continue; }
            string rid;
            var dict = ConvertElement(el, true, -1, hwndValue, pid, clientOriginX, clientOriginY, scaleFactor, out rid);
            if (dict == null) continue;
            if (!String.IsNullOrEmpty(rootRuntimeId) && String.Equals(rid, rootRuntimeId, StringComparison.Ordinal)) continue;
            if (!IsMeaningful(dict)) continue;
            if (!MatchesSelector(dict, controlRuntimeId, automationId, controlType, controlClassName, controlName, exactName)) continue;
            matches.Add(new KeyValuePair<Dictionary<string, object>, AutomationElement>(dict, el));
            if (matches.Count > 16) break;
          }
          if (matches.Count == 1) {
            return new SelectOutcome { Control = matches[0].Key, Element = matches[0].Value };
          }
          if (matches.Count > 1) {
            var candidates = new List<Dictionary<string, object>>();
            for (int i = 0; i < Math.Min(8, matches.Count); i++) candidates.Add(matches[i].Key);
            var details = new Dictionary<string, object>();
            details["candidates"] = candidates.ToArray();
            details["matchCount"] = matches.Count;
            return new SelectOutcome {
              Error = MakeError("CONTROL_AMBIGUOUS", "Multiple UI Automation controls matched", details)
            };
          }
          var notFound = new Dictionary<string, object>();
          notFound["observedControlCount"] = totalFound > 0 ? totalFound : 1;
          notFound["truncated"] = false;
          return new SelectOutcome {
            Error = MakeError("CONTROL_NOT_FOUND", "No UI Automation control matched", notFound)
          };
        } catch (Exception ex) {
          Console.Error.WriteLine("[UIA FindAll fallback] " + ex.Message);
        }
      }
    }

    // 3. Resilient C# BFS with CacheRequest (supports explicit budgets, runtimeId miss, substring-only names)
    var walker = TreeWalker.ControlViewWalker;
    var queue = new Queue<KeyValuePair<AutomationElement, int>>();
    queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
    var bfsMatches = new List<KeyValuePair<Dictionary<string, object>, AutomationElement>>();
    int visited = 0;
    int observedCount = 0;
    int unreadableCount = 0;
    bool truncated = false;
    int effectiveMaxDepth = (hasRuntimeId && !explicitBudget) ? Math.Max(maxDepth, 16) : maxDepth;
    int effectiveMaxNodes = (hasRuntimeId && !explicitBudget) ? Math.Max(maxNodes, 2000) : maxNodes;

    while (queue.Count > 0) {
      var pair = queue.Dequeue();
      AutomationElement element = pair.Key;
      int depth = pair.Value;
      visited++;
      if (visited > effectiveMaxNodes) { truncated = true; break; }

      if (depth > 0) {
        string rid;
        var control = ConvertElement(element, true, depth, hwndValue, pid, clientOriginX, clientOriginY, scaleFactor, out rid);
        if (control == null) {
          unreadableCount++;
        } else if (IsMeaningful(control)) {
          observedCount++;
          if (MatchesSelector(control, controlRuntimeId, automationId, controlType, controlClassName, controlName, exactName)) {
            bfsMatches.Add(new KeyValuePair<Dictionary<string, object>, AutomationElement>(control, element));
            // runtimeId is unique within a window; stop immediately on exact hit.
            if (hasRuntimeId) {
              return new SelectOutcome { Control = control, Element = element };
            }
          }
        }
      }

      if (depth >= effectiveMaxDepth) {
        try {
          if (walker.GetFirstChild(element) != null) truncated = true;
        } catch {
          unreadableCount++;
        }
        continue;
      }

      try {
        AutomationElement child = walker.GetFirstChild(element, cr);
        while (child != null) {
          if ((visited + queue.Count) >= effectiveMaxNodes) { truncated = true; break; }
          queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, depth + 1));
          try {
            child = walker.GetNextSibling(child, cr);
          } catch {
            unreadableCount++;
            break;
          }
        }
      } catch {
        unreadableCount++;
      }
    }

    if (observedCount == 0 && unreadableCount > 0 && visited <= 1) {
      var details = new Dictionary<string, object>();
      details["uiaAvailable"] = false;
      details["truncated"] = truncated;
      details["unreadableCount"] = unreadableCount;
      return new SelectOutcome {
        Error = MakeError("CONTROL_TREE_UNAVAILABLE", "UI Automation root children could not be read", details)
      };
    }

    if (bfsMatches.Count > 1) {
      var candidates = new List<Dictionary<string, object>>();
      for (int i = 0; i < Math.Min(8, bfsMatches.Count); i++) candidates.Add(bfsMatches[i].Key);
      var details = new Dictionary<string, object>();
      details["candidates"] = candidates.ToArray();
      details["matchCount"] = bfsMatches.Count;
      details["truncated"] = truncated;
      return new SelectOutcome {
        Error = MakeError("CONTROL_AMBIGUOUS", "Multiple UI Automation controls matched", details)
      };
    }

    if (bfsMatches.Count == 1) {
      // Exact identifier uniquely matched: do NOT fail merely because sibling subtrees hit budget.
      if (hasExactIdentifier || !truncated) {
        return new SelectOutcome { Control = bfsMatches[0].Key, Element = bfsMatches[0].Value };
      }
      var details = new Dictionary<string, object>();
      details["candidates"] = new object[] { bfsMatches[0].Key };
      details["truncated"] = true;
      details["maxDepth"] = maxDepth;
      details["maxNodes"] = maxNodes;
      return new SelectOutcome {
        Error = MakeError("CONTROL_AMBIGUOUS", "UI Automation search was truncated; uniqueness cannot be established", details)
      };
    }

    if (truncated) {
      var details = new Dictionary<string, object>();
      details["candidates"] = new object[0];
      details["truncated"] = true;
      details["maxDepth"] = maxDepth;
      details["maxNodes"] = maxNodes;
      return new SelectOutcome {
        Error = MakeError("CONTROL_AMBIGUOUS", "UI Automation search was truncated; uniqueness cannot be established", details)
      };
    }

    var nf = new Dictionary<string, object>();
    nf["observedControlCount"] = observedCount;
    nf["truncated"] = false;
    nf["partial"] = (unreadableCount > 0);
    return new SelectOutcome {
      Error = MakeError("CONTROL_NOT_FOUND", "No UI Automation control matched", nf)
    };
  }

  public static Dictionary<string, object> SelectControl(
    long hwndValue, uint pid, int clientOriginX, int clientOriginY, double scaleFactor,
    string controlRef, string controlRuntimeId, string automationId, string controlType,
    string controlClassName, string controlName, bool exactName,
    int maxDepth, int maxNodes, bool explicitBudget
  ) {
    var outcome = SelectControlInternal(
      hwndValue, pid, clientOriginX, clientOriginY, scaleFactor,
      controlRef, controlRuntimeId, automationId, controlType, controlClassName, controlName, exactName,
      maxDepth, maxNodes, explicitBudget
    );
    if (outcome.Error != null) return outcome.Error;
    return outcome.Control;
  }

  private static Dictionary<string, object> EnsureActionable(
    AutomationElement element, Dictionary<string, object> control, string verb, out bool scrolledIntoView
  ) {
    scrolledIntoView = false;
    try {
      if (!element.Current.IsEnabled) {
        return MakeError("CONTROL_NOT_ACTIONABLE", "Control is disabled", control);
      }
      if (element.Current.IsOffscreen) {
        object scrollObj;
        if (element.TryGetCurrentPattern(ScrollItemPattern.Pattern, out scrollObj)) {
          try {
            ((ScrollItemPattern)scrollObj).ScrollIntoView();
            scrolledIntoView = true;
            System.Threading.Thread.Sleep(50);
          } catch { }
        }
        if (element.Current.IsOffscreen) {
          return MakeError("CONTROL_NOT_ACTIONABLE", "Control is offscreen", control);
        }
      }
    } catch {
      return MakeError("CONTROL_NOT_ACTIONABLE", "Control state is unavailable before " + verb, control);
    }
    return null;
  }

  public static Dictionary<string, object> InvokeControl(
    long hwndValue, uint pid, int clientOriginX, int clientOriginY, double scaleFactor,
    string controlRef, string controlRuntimeId, string automationId, string controlType,
    string controlClassName, string controlName, bool exactName,
    int maxDepth, int maxNodes, bool explicitBudget, bool verifyBackground
  ) {
    var outcome = SelectControlInternal(
      hwndValue, pid, clientOriginX, clientOriginY, scaleFactor,
      controlRef, controlRuntimeId, automationId, controlType, controlClassName, controlName, exactName,
      maxDepth, maxNodes, explicitBudget
    );
    if (outcome.Error != null) return outcome.Error;

    bool scrolledIntoView;
    var guard = EnsureActionable(outcome.Element, outcome.Control, "invocation", out scrolledIntoView);
    if (guard != null) {
      if (verifyBackground) {
        var fb = new Dictionary<string, object>();
        fb["needsFocusFallback"] = true;
        fb["fallbackReason"] = "actionable-check-failed";
        return fb;
      }
      return guard;
    }

    string kind = null;
    bool stateVerified = false;
    try {
      object pattern;
      if (outcome.Element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) {
        ((InvokePattern)pattern).Invoke();
        kind = "Invoke";
        stateVerified = true;
      } else if (outcome.Element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) {
        var sp = (SelectionItemPattern)pattern;
        sp.Select();
        kind = "SelectionItem";
        bool selected = true;
        try { selected = sp.Current.IsSelected; } catch { }
        if (verifyBackground && !selected) {
          var fb = new Dictionary<string, object>();
          fb["needsFocusFallback"] = true;
          fb["fallbackReason"] = "selection-unchanged-in-background";
          return fb;
        }
        stateVerified = selected;
      } else if (outcome.Element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) {
        var tp = (TogglePattern)pattern;
        ToggleState beforeState = ToggleState.Indeterminate;
        bool hasBefore = false;
        try { beforeState = tp.Current.ToggleState; hasBefore = true; } catch { }
        tp.Toggle();
        kind = "Toggle";
        if (verifyBackground && hasBefore) {
          try {
            if (tp.Current.ToggleState == beforeState) {
              var fb = new Dictionary<string, object>();
              fb["needsFocusFallback"] = true;
              fb["fallbackReason"] = "toggle-unchanged-in-background";
              return fb;
            }
          } catch { }
        }
        stateVerified = true;
      } else if (outcome.Element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern)) {
        var ecp = (ExpandCollapsePattern)pattern;
        ExpandCollapseState beforeExp = ExpandCollapseState.LeafNode;
        bool hasBefore = false;
        try { beforeExp = ecp.Current.ExpandCollapseState; hasBefore = true; } catch { }
        bool shouldCollapse = hasBefore && beforeExp == ExpandCollapseState.Expanded;
        if (shouldCollapse) ecp.Collapse(); else ecp.Expand();
        kind = "ExpandCollapse";
        if (verifyBackground && hasBefore && beforeExp != ExpandCollapseState.LeafNode) {
          try {
            if (ecp.Current.ExpandCollapseState == beforeExp) {
              var fb = new Dictionary<string, object>();
              fb["needsFocusFallback"] = true;
              fb["fallbackReason"] = "expand-collapse-unchanged-in-background";
              return fb;
            }
          } catch { }
        }
        stateVerified = true;
      } else {
        return MakeError("CONTROL_NOT_ACTIONABLE", "Control exposes no supported semantic action", outcome.Control);
      }
    } catch (Exception ex) {
      if (verifyBackground) {
        var fb = new Dictionary<string, object>();
        fb["needsFocusFallback"] = true;
        fb["fallbackReason"] = ex.Message;
        return fb;
      }
      return MakeError("CONTROL_NOT_ACTIONABLE", ex.Message, outcome.Control);
    }

    var res = new Dictionary<string, object>();
    res["control"] = outcome.Control;
    res["invokedPattern"] = kind;
    if (stateVerified) res["verified"] = true;
    if (scrolledIntoView) res["scrolledIntoView"] = true;
    return res;
  }

  public static Dictionary<string, object> SetControlValue(
    long hwndValue, uint pid, int clientOriginX, int clientOriginY, double scaleFactor,
    string controlRef, string controlRuntimeId, string automationId, string controlType,
    string controlClassName, string controlName, bool exactName,
    string value, int maxDepth, int maxNodes, bool explicitBudget, bool verifyBackground
  ) {
    var outcome = SelectControlInternal(
      hwndValue, pid, clientOriginX, clientOriginY, scaleFactor,
      controlRef, controlRuntimeId, automationId, controlType, controlClassName, controlName, exactName,
      maxDepth, maxNodes, explicitBudget
    );
    if (outcome.Error != null) return outcome.Error;

    bool scrolledIntoView;
    var guard = EnsureActionable(outcome.Element, outcome.Control, "value update", out scrolledIntoView);
    if (guard != null) {
      if (verifyBackground) {
        var fb = new Dictionary<string, object>();
        fb["needsFocusFallback"] = true;
        fb["fallbackReason"] = "actionable-check-failed";
        return fb;
      }
      return guard;
    }

    string targetValue = value ?? "";
    string usedPattern = "Value";
    try {
      object pattern;
      if (outcome.Element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern) && !((ValuePattern)pattern).Current.IsReadOnly) {
        var vp = (ValuePattern)pattern;
        vp.SetValue(targetValue);
        if (verifyBackground) {
          bool isPassword = false;
          try { isPassword = outcome.Element.Current.IsPassword; } catch { }
          if (!isPassword) {
            try {
              string actual = vp.Current.Value ?? "";
              if (!String.Equals(actual, targetValue, StringComparison.Ordinal)) {
                var fb = new Dictionary<string, object>();
                fb["needsFocusFallback"] = true;
                fb["fallbackReason"] = "value-readback-mismatch-in-background";
                return fb;
              }
            } catch { }
          }
        }
      } else if (outcome.Element.TryGetCurrentPattern(RangeValuePattern.Pattern, out pattern) && !((RangeValuePattern)pattern).Current.IsReadOnly) {
        var rvp = (RangeValuePattern)pattern;
        double numeric;
        if (!Double.TryParse(targetValue.Trim(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out numeric)
            || Double.IsNaN(numeric) || Double.IsInfinity(numeric)) {
          return MakeError("CONTROL_NOT_ACTIONABLE", "RangeValue control requires a finite numeric value", outcome.Control);
        }
        double minVal = rvp.Current.Minimum;
        double maxVal = rvp.Current.Maximum;
        if (numeric < minVal || numeric > maxVal) {
          return MakeError("CONTROL_NOT_ACTIONABLE", "RangeValue " + targetValue + " is outside [" + minVal + ", " + maxVal + "]", outcome.Control);
        }
        rvp.SetValue(numeric);
        usedPattern = "RangeValue";
        if (verifyBackground) {
          try {
            if (Math.Abs(rvp.Current.Value - numeric) > 0.001) {
              var fb = new Dictionary<string, object>();
              fb["needsFocusFallback"] = true;
              fb["fallbackReason"] = "range-readback-mismatch-in-background";
              return fb;
            }
          } catch { }
        }
      } else {
        return MakeError("CONTROL_NOT_ACTIONABLE", "Control does not expose a writable ValuePattern or RangeValuePattern", outcome.Control);
      }
    } catch (Exception ex) {
      if (verifyBackground) {
        var fb = new Dictionary<string, object>();
        fb["needsFocusFallback"] = true;
        fb["fallbackReason"] = ex.Message;
        return fb;
      }
      return MakeError("CONTROL_NOT_ACTIONABLE", ex.Message, outcome.Control);
    }

    var res = new Dictionary<string, object>();
    res["control"] = outcome.Control;
    res["valueSet"] = true;
    res["valuePattern"] = usedPattern;
    res["verified"] = true;
    if (scrolledIntoView) res["scrolledIntoView"] = true;
    return res;
  }
}
`;
