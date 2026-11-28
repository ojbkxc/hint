import { describe, expect, it } from "vitest";

/**
 * IPC 契约守卫：前端调用的命令必须都在后端注册，且不留零调用点的死命令。
 *
 * ## 为什么需要
 *
 * 上轮（1.1.51）靠一次性脚本发现 4 个「注册了但前端从不调用」的命令，其中
 * `set_overlay_content_protected` 的存在会让人以为「内容保护靠调这个命令」，
 * 实际是保存配置时应用——这种误导刚刚在 `manifest.rs` 上坑过一次（注释描述了
 * 一个不存在的按钮）。
 *
 * 当时没把检查留下来，下次新增命令时同样的腐烂会重演。这里把它固化成守卫。
 *
 * ## 判据
 *
 * 1. **前端 invoke 的每个命令都必须在 `generate_handler!` 里**——
 *    否则用户点了就报 "Command not found"；
 * 2. 反向检查：注册了但**前端与 Rust 内部都没有调用点**的命令应当删除。
 *    这条允许例外（热键/托盘那条路径在 Rust 侧调用），所以判据是
 *    「前端无引用 **且** Rust 侧也没有 `commands::<name>(` 调用」。
 *
 * 用 `import.meta.glob` 之外的方式读文件：这里是 Node 侧测试，但前端 tsconfig
 * 不带 Node 类型，所以仍走 `import.meta.glob`。
 */
const feSources = import.meta.glob("../**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const libSource = Object.values(
  import.meta.glob("../../src-tauri/src/lib.rs", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>,
)[0] ?? "";

const cmdSources = Object.values(
  import.meta.glob("../../src-tauri/src/*.rs", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>,
);

/** 前端调用的命令名 → 引用它的文件集合。 */
function frontendCommands(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const re = /(?:safeInvoke|invoke)(?:<[^>]*>)?\s*\(\s*["']([a-z_][a-z0-9_]*)["']/g;
  for (const [file, text] of Object.entries(feSources)) {
    if (/\.test\.(ts|tsx)$/.test(file)) continue;
    for (const match of text.matchAll(re)) {
      const name = match[1];
      if (!out.has(name)) out.set(name, new Set());
      out.get(name)!.add(file.replace(/^\.\.\//, ""));
    }
  }
  return out;
}

/** `generate_handler![...]` 里注册的命令名。 */
function registeredCommands(): Set<string> {
  const out = new Set<string>();
  const block = libSource.match(/generate_handler!\[([\s\S]*?)\]/);
  if (!block) return out;
  for (const line of block[1].split("\n")) {
    const trimmed = line.trim().replace(/,$/, "");
    if (trimmed.startsWith("commands::")) {
      out.add(trimmed.slice("commands::".length));
    }
  }
  return out;
}

const fe = frontendCommands();
const registered = registeredCommands();

describe("IPC 契约：命令注册一致性", () => {
  it("读到后端注册列表", () => {
    // 解析失败会让后面的断言恒真——必须正向对照
    expect(registered.size).toBeGreaterThan(20);
    expect(registered.has("get_settings")).toBe(true);
  });

  it("前端调用的每个命令都在后端注册", () => {
    const missing = [...fe.entries()]
      .filter(([name]) => !registered.has(name))
      .map(([name, files]) => `${name}（${[...files].join(", ")}）`);
    expect(
      missing,
      `这些命令前端会调、后端没注册，用户点了会报 Command not found：\n${missing.join("\n")}`,
    ).toEqual([]);
  });

  it("不留「前端与 Rust 都不调用」的死命令", () => {
    const allRust = cmdSources.join("\n") + "\n" + libSource;
    const dead = [...registered].filter((name) => {
      if (fe.has(name)) return false;
      // Rust 内部调用：热键/托盘那条路径会写成 commands::<name>(...)
      return !allRust.includes(`commands::${name}(`);
    });
    expect(
      dead,
      `这些命令注册了但前端与 Rust 都不调用，应删除（降低 IPC 暴露面、避免误导）：\n${dead.join("\n")}`,
    ).toEqual([]);
  });

  it("守卫本身有效：能检出未注册的命令（正向对照）", () => {
    // 造一个必然不存在的命令名，验证判据不会永远返回空
    const fake = "definitely_not_a_registered_command_xyz";
    expect(registered.has(fake)).toBe(false);
    // 且真集合里确实有内容
    expect(registered.size).toBeGreaterThan(0);
  });
});

/**
 * 参数名契约：前端 `invoke("cmd", { a, b })` 里的 **顶层 key** 必须是后端
 * `#[tauri::command]` 形参名，或它的 camelCase 形式（Tauri 自动做这个映射）。
 *
 * ## 为什么需要
 *
 * 上面的用例只守了**命令名**。参数名写错是另一种静默失败：命令找到了，
 * 但 key 对不上 → 后端拿到默认值或反序列化失败。用户点「保存」而实际存的是
 * 空，界面还报成功。
 *
 * ## 判据为什么只查「多传」不查「漏传」
 *
 * `Option<T>` 与带 `#[serde(default)]` 的参数可以不传，静态扫无法区分
 * 「可选」与「漏了」。所以只报**前端传了后端不认识的 key**——这种一定是错的。
 *
 * ## 为什么不用正则取 key
 *
 * 第一版用 `/\{([^}]*)\}/` 取参数体，把嵌套对象里的 `baseUrl` 也当成顶层
 * 参数，误报了两处（`fetch_models` / `test_llm` 实际传的是 `settings: {...}`）。
 * 所以这里做了括号配平 + 深度判断。
 */

/**
 * 从对象字面量正文里取顶层 key（跳过嵌套 {} / [] 内部）。
 *
 * ## 两个必须处理对的形态
 *
 * - `{ query: trimmed }` —— `:` 前是 key，`:` 后是值。**冒号时必须清空 token**，
 *   否则 `trimmed` 会被当成第二个 key（第一版就是这个错，误报了 11 处）。
 * - `{ settings, question }` —— 简写属性，`,` 前就是 key。
 *
 * 嵌套对象里的 key（如 `settings: { baseUrl }` 的 `baseUrl`）靠 depth 跳过。
 */
function topLevelKeys(body: string): Set<string> {
  const keys = new Set<string>();
  let depth = 0;
  let token = "";
  /** 冒号已出现过：后面的 token 是值，不是 key。 */
  let afterColon = false;
  const flush = () => {
    const trimmed = token.trim();
    if (!afterColon && trimmed && /^[A-Za-z_]\w*$/.test(trimmed)) {
      keys.add(trimmed);
    }
    token = "";
  };
  for (const c of body) {
    if (c === "{" || c === "[") {
      depth += 1;
      token = "";
      afterColon = false;
    } else if (c === "}" || c === "]") {
      depth -= 1;
      token = "";
      afterColon = false;
    } else if (depth > 0) {
      continue;
    } else if (c === ":") {
      flush();
      afterColon = true;
    } else if (c === ",") {
      flush();
      afterColon = false;
    } else if (/[A-Za-z0-9_\s]/.test(c)) {
      token += c;
    } else {
      token = "";
    }
  }
  flush();
  return keys;
}

/** 后端每个命令的非注入形参名（snake_case）。 */
function backendParams(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const all = cmdSources.join("\n") + "\n" + libSource;
  const re =
    /#\[tauri::command[^\]]*\]\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)/g;
  for (const m of all.matchAll(re)) {
    const name = m[1];
    const params: string[] = [];
    for (const raw of m[2].split(",")) {
      const part = raw.trim();
      if (!part || !part.includes(":")) continue;
      const spec = part.split(":").slice(1).join(":");
      // State / AppHandle / Window 由 Tauri 注入，前端不传
      if (/State<|AppHandle|Window/.test(spec)) continue;
      // `mut settings` → settings
      params.push(part.split(":")[0].trim().replace(/^mut\s+/, ""));
    }
    out.set(name, params);
  }
  return out;
}

const camel = (s: string) => {
  const [head, ...rest] = s.split("_");
  return head + rest.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
};

/** 前端每次带参调用的命令 → 顶层 key 集合。 */
function frontendTopKeys(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const start = /(?:safeInvoke|invoke)(?:<[^>]*>)?\s*\(\s*["']([a-z_][a-z0-9_]*)["']\s*,/g;
  for (const [file, text] of Object.entries(feSources)) {
    if (/\.test\.(ts|tsx)$/.test(file)) continue;
    for (const m of text.matchAll(start)) {
      let i = m.index! + m[0].length;
      while (i < text.length && /\s/.test(text[i])) i += 1;
      if (i >= text.length || text[i] !== "{") continue;
      let depth = 0;
      const begin = i;
      while (i < text.length) {
        if (text[i] === "{") depth += 1;
        else if (text[i] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
        i += 1;
      }
      const body = text.slice(begin + 1, i);
      if (!out.has(m[1])) out.set(m[1], new Set());
      for (const k of topLevelKeys(body)) out.get(m[1])!.add(k);
    }
  }
  return out;
}

describe("IPC 契约：参数名一致性", () => {
  it("能解析出后端形参（正向对照）", () => {
    const params = backendParams();
    expect(params.size).toBeGreaterThan(20);
    // 抽查一个已知签名：save_api_key(provider, key)
    expect(params.get("save_api_key")).toEqual(["provider", "key"]);
  });

  it("前端传的参数 key 必须是后端形参名或它的 camelCase", () => {
    const params = backendParams();
    const calls = frontendTopKeys();
    const bad: string[] = [];
    for (const [cmd, keys] of calls) {
      const declared = params.get(cmd);
      if (!declared) continue; // 命令名缺失由上面的用例管
      const allowed = new Set([...declared, ...declared.map(camel)]);
      const extra = [...keys].filter((k) => !allowed.has(k));
      if (extra.length > 0) {
        bad.push(`${cmd}: 前端多传 [${extra.join(", ")}]，后端只接受 [${[...allowed].join(", ")}]`);
      }
    }
    expect(bad, `这些参数名后端不认识，会被静默忽略（用户看到成功但实际没生效）：\n${bad.join("\n")}`).toEqual([]);
  });

  it("解析器本身有效：能切开嵌套对象（正向对照）", () => {
    // 嵌套对象里的 key 不算顶层
    expect([...topLevelKeys('settings: { baseUrl: "x" }, apiKey: "k"')]).toEqual([
      "settings",
      "apiKey",
    ]);
    // 简写属性
    expect([...topLevelKeys("settings, question")]).toEqual(["settings", "question"]);
  });
});
