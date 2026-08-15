window.__ModuleLoader__.load({
  id: "@dsh-external/dsh-plugin-backup",
  factory: (require) => {
    var exports = { exports: {} }.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    let React = require("react");
    var useState = React.useState;
    var useCallback = React.useCallback;
    var useRef = React.useRef;
    //#region panel
    /**
     * 插件备份面板（设置页 section，UI 对齐官方「模型」设置页设计语言，
     * 全部 token 走 --dsw-alias-*，零 CSS 依赖，inline 样式）：
     * - 导出 JSON：GET /api/plugin-backup/export → 浏览器下载 dsh-plugins-*.json
     * - 导入还原：选文件 → POST /api/plugin-backup/restore → 逐项结果
     */
    var sectionStyle = {
      display: "flex",
      flexDirection: "column",
      gap: 12,
      maxWidth: 720,
      color: "var(--dsw-alias-label-primary)"
    };
    var titleStyle = {
      margin: 0,
      fontSize: 16,
      lineHeight: "24px",
      fontWeight: 500,
      color: "var(--dsw-alias-label-primary)"
    };
    var introStyle = {
      margin: 0,
      fontSize: 14,
      lineHeight: "22px",
      color: "var(--dsw-alias-label-tertiary)"
    };
    var cardStyle = {
      border: "1px solid var(--dsw-alias-border-l2)",
      borderRadius: 12,
      padding: "14px 16px",
      display: "flex",
      flexDirection: "column",
      gap: 14,
      background: "var(--dsw-alias-bg-module-platform)"
    };
    var btnRowStyle = { display: "flex", gap: 8, flexWrap: "wrap" };
    var btnBaseStyle = {
      padding: "6px 14px",
      borderRadius: 8,
      fontSize: 13,
      lineHeight: "20px",
      fontWeight: 500,
      border: "1px solid var(--dsw-alias-border-l2)",
      background: "var(--dsw-alias-bg-layer-1)",
      color: "var(--dsw-alias-label-primary)",
      cursor: "pointer"
    };
    var btnBusyStyle = { opacity: 0.6, cursor: "default" };
    var savedStyle = {
      margin: 0,
      fontSize: 12,
      lineHeight: "18px",
      color: "var(--dsw-alias-state-success-primary)"
    };
    var errorStyle = {
      margin: 0,
      fontSize: 12,
      lineHeight: "18px",
      color: "var(--dsw-alias-state-error-primary)"
    };
    var resultRowStyle = {
      display: "flex",
      gap: 8,
      alignItems: "baseline",
      fontSize: 12,
      lineHeight: "18px"
    };
    var resultNameStyle = {
      color: "var(--dsw-alias-label-primary)",
      fontFamily: "ui-monospace, monospace"
    };
    var resultMsgStyle = {
      color: "var(--dsw-alias-label-tertiary)",
      flex: 1
    };
    function statusColor(status) {
      if (status === "installed") return "var(--dsw-alias-state-success-primary)";
      if (status === "failed") return "var(--dsw-alias-state-error-primary)";
      return "var(--dsw-alias-label-secondary)";
    }
    function statusLabel(status) {
      if (status === "installed") return "已安装";
      if (status === "failed") return "失败";
      return "已跳过";
    }
    function stamp() {
      return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    }
    function BackupPanel() {
      var _a = useState(void 0), error = _a[0], setError = _a[1];
      var _b = useState(false), exporting = _b[0], setExporting = _b[1];
      var _c = useState(false), restoring = _c[0], setRestoring = _c[1];
      var _d = useState(void 0), count = _d[0], setCount = _d[1];
      var _e = useState(void 0), results = _e[0], setResults = _e[1];
      var fileRef = useRef(null);
      var exportJson = useCallback(async () => {
        setExporting(true);
        setError(void 0);
        try {
          var res = await fetch("/api/plugin-backup/export", { headers: { accept: "application/json" } });
          var body = await res.json();
          if (body.ok !== true) throw new Error(body.message ?? "export failed");
          var snapshot = body.snapshot;
          if (!window.confirm("导出内容包含 API Key 等敏感配置（.credentials.yaml / settings.yaml / qvl-vision.json 等），文件请勿上传公开仓库或分享。确定导出？")) return;
          var blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
          var url = URL.createObjectURL(blob);
          var a = document.createElement("a");
          a.href = url;
          a.download = "dsh-plugins-" + stamp() + ".json";
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          setCount({ plugins: (snapshot.plugins ?? []).length, skills: (snapshot.skills ?? []).length, config: (snapshot.config?.files ?? []).length });
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught));
        } finally {
          setExporting(false);
        }
      }, []);
      var onPickFile = useCallback(async (event) => {
        var file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        setRestoring(true);
        setError(void 0);
        setResults(void 0);
        setCount(void 0);
        try {
          var text = await file.text();
          var snapshot;
          try {
            snapshot = JSON.parse(text);
          } catch (_f) {
            throw new Error("文件不是合法 JSON");
          }
          if (!Array.isArray(snapshot?.plugins) && !Array.isArray(snapshot?.skills) && !Array.isArray(snapshot?.config?.files)) throw new Error("JSON 缺少 plugins/skills/config（不是本插件导出的快照）");
          var nP = (snapshot.plugins ?? []).length;
          var nS = (snapshot.skills ?? []).length;
          var nC = (snapshot.config?.files ?? []).length;
          if (!window.confirm("将从快照还原 " + nP + " 个插件 + " + nS + " 个技能 + " + nC + " 个配置文件（含敏感凭据，同名覆盖；bundle 类装后需重启 web 生效）。继续？")) return;
          var res = await fetch("/api/plugin-backup/restore", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ snapshot })
          });
          var body = await res.json();
          if (body.ok !== true) throw new Error(body.message ?? "restore failed");
          setResults(body.results ?? []);
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught));
        } finally {
          setRestoring(false);
        }
      }, []);
      return React.createElement(
        "div",
        { style: sectionStyle },
        React.createElement("h2", { style: titleStyle }, "插件备份"),
        React.createElement("p", { style: introStyle }, "一键导出当前已安装的第三方插件、自定义技能（~/.dsh/skills）与配置文件（~/.dsh 根下，含 API Key / 模型提供商）为 JSON 快照（浏览器下载）；也可从 JSON 快照一键增量还原——已安装的自动跳过，缺失的重新安装（bundle 进层栈重启生效 / 非 bundle 写 insert 行实时挂载；技能与配置按原路径写回）。⚠️ 导出的 JSON 含敏感密钥，请勿上传公开仓库或分享。"),
        error !== void 0
          ? React.createElement("p", { style: errorStyle }, error)
          : null,
        React.createElement(
          "div",
          { style: cardStyle },
          React.createElement(
            "div",
            { style: btnRowStyle },
            React.createElement("button", {
              onClick: () => { exportJson(); },
              disabled: exporting,
              style: Object.assign({}, btnBaseStyle, exporting ? btnBusyStyle : {})
            }, exporting ? "导出中…" : "导出 JSON"),
            React.createElement("button", {
              onClick: () => { fileRef.current?.click(); },
              disabled: restoring,
              style: Object.assign({}, btnBaseStyle, restoring ? btnBusyStyle : {})
            }, restoring ? "还原中…" : "导入还原"),
            React.createElement("input", {
              ref: fileRef,
              type: "file",
              accept: "application/json,.json",
              style: { display: "none" },
              onChange: onPickFile
            })
          ),
          count !== void 0
            ? React.createElement("p", { style: savedStyle }, "已导出 " + count.plugins + " 个插件 + " + count.skills + " 个技能 + " + count.config + " 个配置文件：浏览器已下载 dsh-plugins-*.json")
            : null,
          results !== void 0 && results.length > 0
            ? React.createElement(
                "div",
                { style: { display: "flex", flexDirection: "column", gap: 6 } },
                results.map(function (r, i) {
                  return React.createElement(
                    "div",
                    { key: i, style: resultRowStyle },
                    React.createElement("span", { style: { color: statusColor(r.status), fontWeight: 500, minWidth: 48 } }, statusLabel(r.status)),
                    React.createElement("span", { style: resultNameStyle }, r.name),
                    React.createElement("span", { style: resultMsgStyle }, r.message ?? "")
                  );
                })
              )
            : null
        )
      );
    }
    //#endregion
    //#region client entry
    /** Cordis 插件名。 */
    var name = "dsh-plugin-backup-client";
    /** 需要 slots（settings.section 插槽）。 */
    var inject = ["slots"];
    /** 注册设置页「插件备份」面板（order 61，紧随「插件」面板之后）。 */
    function apply(ctx) {
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "plugin-backup",
        order: 61,
        label: () => "插件备份",
        inject: () => ({})
      }, BackupPanel));
    }
    //#endregion
    exports.apply = apply;
    exports.inject = inject;
    exports.name = name;
    return exports;
  }
});
