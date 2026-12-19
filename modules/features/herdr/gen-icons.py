import json
import os
import sys

# VS Code built-in + common languageId mappings for extensions and filenames
# that material-icon-theme resolves via `languageIds` rather than duplicating
# in `fileExtensions` / `fileNames` (e.g. .ts, .js, .yaml, .html, .php, .envrc).
VSCODE_LANG_EXTS = {
    "ascx": "xml",
    "aspx": "html",
    "atom": "xml",
    "axaml": "xml",
    "axml": "xml",
    "babelrc": "jsonc",
    "bas": "vb",
    "bash_aliases": "shellscript",
    "bash_login": "shellscript",
    "bash_logout": "shellscript",
    "bash_profile": "shellscript",
    "bashrc": "shellscript",
    "bowerrc": "json",
    "bpmn": "xml",
    "brs": "vb",
    "c++m": "cpp",
    "ccm": "cpp",
    "cff": "yaml",
    "cginc": "hlsl",
    "cjs": "javascript",
    "cljx": "clojure",
    "clojure": "clojure",
    "cls": "tex",
    "color-theme.json": "jsonc",
    "compute": "hlsl",
    "copilot-instructions.md": "instructions",
    "copilotmd": "markdown",
    "cpy": "python",
    "cshrc": "shellscript",
    "csl": "xml",
    "csproj.user": "xml",
    "ctp": "php",
    "cts": "typescript",
    "cxxm": "cpp",
    "diff": "diff",
    "directory": "properties",
    "dita": "xml",
    "ditamap": "xml",
    "dsql": "sql",
    "dtml": "xml",
    "ebuild": "shellscript",
    "eclass": "shellscript",
    "editorconfig": "properties",
    "edn": "clojure",
    "ent": "xml",
    "es6": "javascript",
    "eslintrc": "jsonc",
    "eslintrc.json": "jsonc",
    "eyaml": "yaml",
    "eyml": "yaml",
    "fsscript": "fsharp",
    "fx": "hlsl",
    "fxh": "hlsl",
    "fxml": "xml",
    "gemspec": "ruby",
    "geojson": "json",
    "git-blame-ignore-revs": "ignore",
    "gitattributes": "properties",
    "gitconfig": "properties",
    "gitignore": "ignore",
    "gitignore_global": "ignore",
    "gitmodules": "properties",
    "gvy": "groovy",
    "gyp": "python",
    "gypi": "python",
    "h.in": "cpp",
    "handlebars": "handlebars",
    "har": "json",
    "hintrc": "jsonc",
    "hjs": "handlebars",
    "hlsli": "hlsl",
    "hpp.in": "cpp",
    "html": "html",
    "icon-theme.json": "jsonc",
    "ipp": "cpp",
    "ipy": "python",
    "isml": "xml",
    "ixx": "cpp",
    "jav": "java",
    "jmx": "xml",
    "js": "javascript",
    "jscsrc": "json",
    "jsfmtrc": "jsonc",
    "jshintrc": "jsonc",
    "jshtm": "html",
    "jslintrc": "json",
    "jsonld": "json",
    "language-configuration.json": "jsonc",
    "launch": "xml",
    "litcoffee": "markdown",
    "ltx": "latex",
    "m": "objective-c",
    "mak": "makefile",
    "markdn": "markdown",
    "mdown": "markdown",
    "mdtext": "markdown",
    "mdtxt": "markdown",
    "mdwn": "markdown",
    "menu": "xml",
    "mkd": "markdown",
    "mkdn": "markdown",
    "mm": "objective-cpp",
    "mts": "typescript",
    "nf": "groovy",
    "npmignore": "ignore",
    "npmrc": "properties",
    "opml": "xml",
    "owl": "xml",
    "pac": "javascript",
    "php": "php",
    "php4": "php",
    "php5": "php",
    "phtml": "php",
    "pod": "perl",
    "podspec": "ruby",
    "profile": "shellscript",
    "proj": "xml",
    "psgi": "perl",
    "psh": "hlsl",
    "psrc": "powershell",
    "publishsettings": "xml",
    "pubxml": "xml",
    "pubxml.user": "xml",
    "pyi": "python",
    "pyt": "python",
    "pyw": "python",
    "rake": "ruby",
    "razor": "razor",
    "rbi": "ruby",
    "rbx": "ruby",
    "rdf": "xml",
    "rej": "diff",
    "repo": "properties",
    "rhistory": "r",
    "rhtml": "html",
    "rjs": "ruby",
    "rng": "xml",
    "ronn": "markdown",
    "rprofile": "r",
    "rpy": "python",
    "rss": "xml",
    "rt": "r",
    "ru": "ruby",
    "service": "systemd-unit-file",
    "shproj": "xml",
    "shtml": "html",
    "socket": "systemd-unit-file",
    "storyboard": "xml",
    "t": "perl",
    "targets": "xml",
    "tcshrc": "shellscript",
    "tex": "latex",
    "timer": "systemd-unit-file",
    "tld": "xml",
    "tmx": "xml",
    "toolset.jsonc": "jsonc",
    "tpp": "cpp",
    "ts": "typescript",
    "ts.map": "json",
    "txx": "cpp",
    "vba": "vb",
    "vbproj": "xml",
    "vbproj.user": "xml",
    "volt": "html",
    "vsh": "hlsl",
    "vuerc": "json",
    "webmanifest": "json",
    "winget": "yaml",
    "workbook": "markdown",
    "wsdl": "xml",
    "wxi": "xml",
    "wxl": "xml",
    "wxs": "xml",
    "xbl": "xml",
    "xht": "html",
    "xib": "xml",
    "xliff": "xml",
    "xoml": "xml",
    "xpdl": "xml",
    "xprofile": "shellscript",
    "xsession": "shellscript",
    "xsessionrc": "shellscript",
    "xul": "xml",
    "yaml": "yaml",
    "yaml-tmpreferences": "yaml",
    "yaml-tmtheme": "yaml",
    "yash_profile": "shellscript",
    "yashrc": "shellscript",
    "yml": "yaml",
    "zlogin": "shellscript",
    "zlogout": "shellscript",
    "zprofile": "shellscript",
    "zsh-theme": "shellscript",
    "zshenv": "shellscript",
    "zshrc": "shellscript",
}

VSCODE_LANG_FILES = {
    ".devcontainer.json": "jsonc",
    ".envrc": "shellscript",
    ".hushlogin": "shellscript",
    ".vscodeignore": "ignore",
    "apkbuild": "shellscript",
    "appraisals": "ruby",
    "argv.json": "jsonc",
    "bashrc_apple_terminal": "shellscript",
    "berksfile": "ruby",
    "berksfile.lock": "ruby",
    "brewfile": "ruby",
    "capfile": "ruby",
    "cheffile": "ruby",
    "commit_editmsg": "git-commit",
    "dangerfile": "ruby",
    "deliverfile": "ruby",
    "devcontainer.json": "jsonc",
    "extensions.json": "jsonc",
    "git-rebase-todo": "git-rebase",
    "gitconfig": "properties",
    "guardfile": "ruby",
    "gymfile": "ruby",
    "hobofile": "ruby",
    "jakefile": "javascript",
    "keybindings.json": "jsonc",
    "launch.json": "jsonc",
    "matchfile": "ruby",
    "mcp.json": "jsonc",
    "merge_msg": "git-commit",
    "ocamlmakefile": "makefile",
    "pkgbuild": "shellscript",
    "podfile": "ruby",
    "profiles.json": "jsonc",
    "puppetfile": "ruby",
    "rakefile": "ruby",
    "rantfile": "ruby",
    "scanfile": "ruby",
    "settings.json": "jsonc",
    "snapfile": "ruby",
    "tasks.json": "jsonc",
    "thorfile": "ruby",
    "zlogin": "shellscript",
    "zlogout": "shellscript",
    "zprofile": "shellscript",
    "zshenv": "shellscript",
    "zshrc": "shellscript",
    "zshrc_apple_terminal": "shellscript",
}

# Custom Material-styled icons bundled in ./icons/ (plus extra aliases to
# built-in material-icon-theme icons) for folders/tools missing upstream.
CUSTOM_FILES = {
    "devenv.nix": "devenv.svg",
    "devenv.local.nix": "devenv.svg",
    "devenv.yaml": "devenv.svg",
    "devenv.yml": "devenv.svg",
    "devenv.local.yaml": "devenv.svg",
    "devenv.local.yml": "devenv.svg",
    "devenv.lock": "devenv.svg",
    ".devenv.flake.nix": "devenv.svg",
    ".envrc": "direnv.svg",
    ".direnvrc": "direnv.svg",
    "direnvrc": "direnv.svg",
    "direnv.toml": "direnv.svg",
    ".tmux.conf": "tmux.svg",
    ".tmux.conf.local": "tmux.svg",
    "tmux.conf": "tmux.svg",
    ".fallowrc.json": "fallow.svg",
    ".fallow.json": "fallow.svg",
    "fallow.json": "fallow.svg",
    ".fallow.toml": "fallow.svg",
    "fallow.toml": "fallow.svg",
    "valkey.conf": "valkey.svg",
    "buildspec.yml": "codebuild.svg",
    "buildspec.yaml": "codebuild.svg",
}

CUSTOM_LIGHT_VARIANTS = {
    "devenv.svg": "devenv_light.svg",
    "fallow.svg": "fallow_light.svg",
}

CUSTOM_LIGHT_FILES = {
    k: CUSTOM_LIGHT_VARIANTS[v]
    for k, v in CUSTOM_FILES.items()
    if v in CUSTOM_LIGHT_VARIANTS
}

CUSTOM_FOLDER_STEMS = {
    ".devenv": "folder-devenv",
    "devenv": "folder-devenv",
    ".direnv": "folder-direnv",
    "direnv": "folder-direnv",
    "host": "folder-server",
    "hosts": "folder-server",
    "sys": "folder-system",
    "system": "folder-system",
    "driver": "folder-drivers",
    "drivers": "folder-drivers",
    "term": "folder-terminal",
    "terminal": "folder-terminal",
    "terminals": "folder-terminal",
    ".tmux": "folder-tmux",
    "tmux": "folder-tmux",
    "umbriel": "folder-umbriel",
    ".fallow": "folder-fallow",
    "fallow": "folder-fallow",
    "s3": "folder-s3",
    "valkey": "folder-valkey",
    "loadtest": "folder-benchmark",
    "loadtests": "folder-benchmark",
    "load-test": "folder-benchmark",
    "load-tests": "folder-benchmark",
    "codebuild": "folder-codebuild",
    "diagram": "folder-diagrams",
    "diagrams": "folder-diagrams",
    ".noctalia": "folder-noctalia",
    "noctalia": "folder-noctalia",
    ".herdr": "folder-herdr",
    "herdr": "folder-herdr",
    "herdr-app": "folder-herdr",
}

CUSTOM_FOLDERS = {k: f"{v}.svg" for k, v in CUSTOM_FOLDER_STEMS.items()}
CUSTOM_FOLDERS_OPEN = {k: f"{v}-open.svg" for k, v in CUSTOM_FOLDER_STEMS.items()}


def main():
    manifest_path, out_path = sys.argv[1], sys.argv[2]
    with open(manifest_path, encoding="utf-8") as f:
        data = json.load(f)

    defs = {
        k: os.path.basename(v["iconPath"])
        for k, v in data.get("iconDefinitions", {}).items()
        if isinstance(v, dict) and v.get("iconPath")
    }

    def resolve_map(mapping):
        return {
            k.lower(): defs[v]
            for k, v in (mapping or {}).items()
            if v in defs
        }

    def resolve_lang_map(lang_source, lids):
        out = {}
        for k, lid in lang_source.items():
            icon_id = lids.get(lid)
            if icon_id and icon_id in defs:
                out[k.lower()] = defs[icon_id]
        return out

    light = data.get("light", {})
    lids = data.get("languageIds", {})
    light_lids = light.get("languageIds", {})

    payload = {
        "defFile": defs[data["file"]],
        "defFolder": defs[data["folder"]],
        "defFolderOpen": defs[data["folderExpanded"]],
        "files": {**resolve_map(data.get("fileNames")), **CUSTOM_FILES},
        "exts": resolve_map(data.get("fileExtensions")),
        "folders": {**resolve_map(data.get("folderNames")), **CUSTOM_FOLDERS},
        "foldersOpen": {**resolve_map(data.get("folderNamesExpanded")), **CUSTOM_FOLDERS_OPEN},
        "langFiles": resolve_lang_map(VSCODE_LANG_FILES, lids),
        "langExts": resolve_lang_map(VSCODE_LANG_EXTS, lids),
        "lightFiles": {**resolve_map(light.get("fileNames")), **CUSTOM_LIGHT_FILES},
        "lightExts": resolve_map(light.get("fileExtensions")),
        "lightFolders": resolve_map(light.get("folderNames")),
        "lightFoldersOpen": resolve_map(light.get("folderNamesExpanded")),
        "lightLangFiles": resolve_lang_map(VSCODE_LANG_FILES, light_lids),
        "lightLangExts": resolve_lang_map(VSCODE_LANG_EXTS, light_lids),
        "ghWorkflow": defs.get("github-actions-workflow", defs.get("yaml", defs[data["file"]])),
        "docker": defs.get("docker", defs[data["file"]]),
        "tsconfig": defs.get("tsconfig", defs.get("json", defs[data["file"]])),
        "jsconfig": defs.get("jsconfig", defs.get("json", defs[data["file"]])),
        "devenv": "devenv.svg",
        "devenvLight": "devenv_light.svg",
        "direnv": "direnv.svg",
        "codebuild": "codebuild.svg",
    }

    js = f"""// Generated from PKief.material-icon-theme at Nix build time.
const DATA = {json.dumps(payload, separators=(",", ":"))};
const PREFIX = "material-icons/";

export function isLightTheme(t) {{
  const hex = typeof t?.background === "string" ? t.background.replace("#", "") : "";
  if (hex.length < 6) return false;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 140;
}}

export function folderIcon(name, open = false, light = false) {{
  const lower = String(name || "").toLowerCase();
  const icon = open
    ? (light && DATA.lightFoldersOpen[lower]) || DATA.foldersOpen[lower] || DATA.defFolderOpen
    : (light && DATA.lightFolders[lower]) || DATA.folders[lower] || DATA.defFolder;
  return PREFIX + icon;
}}

function matchExt(parts, lightMap, darkMap, light) {{
  for (let i = 1; i < parts.length; i++) {{
    const ext = parts.slice(i).join(".");
    const hit = (light && lightMap[ext]) || darkMap[ext];
    if (hit) return hit;
  }}
  return null;
}}

function matchCustomPattern(lower, light) {{
  if (/^\\.envrc\\..+$/.test(lower)) return DATA.direnv;
  if (/^devenv\\..+\\.(nix|ya?ml)$/.test(lower)) return light ? DATA.devenvLight : DATA.devenv;
  if (/^buildspec[.-].+\\.ya?ml$/.test(lower)) return DATA.codebuild;
  return null;
}}

function matchPattern(lower) {{
  if (lower.startsWith("dockerfile.") || lower.startsWith("containerfile.")) return DATA.docker;
  if (/^(compose\\..+|.*docker.*compose.*)\\.ya?ml$/.test(lower)) return DATA.docker;
  if (/^tsconfig[.-].+\\.json$/.test(lower)) return DATA.tsconfig;
  if (/^jsconfig[.-].+\\.json$/.test(lower)) return DATA.jsconfig;
  return null;
}}

export function fileIcon(name, light = false, relPath = "") {{
  if (relPath && /(^|[\\\\/])\\.github[\\\\/]workflows[\\\\/][^\\\\/]+\\.ya?ml$/i.test(relPath)) {{
    return PREFIX + DATA.ghWorkflow;
  }}
  const lower = String(name || "").toLowerCase();
  const exact = (light && DATA.lightFiles[lower]) || DATA.files[lower];
  if (exact) return PREFIX + exact;

  const byCustom = matchCustomPattern(lower, light);
  if (byCustom) return PREFIX + byCustom;

  const parts = lower.split(".");
  if (parts.length > 1) {{
    const byExt = matchExt(parts, DATA.lightExts, DATA.exts, light);
    if (byExt) return PREFIX + byExt;
  }}

  const byPattern = matchPattern(lower);
  if (byPattern) return PREFIX + byPattern;

  const byLangFile = (light && DATA.lightLangFiles[lower]) || DATA.langFiles[lower];
  if (byLangFile) return PREFIX + byLangFile;

  if (parts.length > 1) {{
    const byLangExt = matchExt(parts, DATA.lightLangExts, DATA.langExts, light);
    if (byLangExt) return PREFIX + byLangExt;
  }}

  return PREFIX + DATA.defFile;
}}
"""

    with open(out_path, "w", encoding="utf-8") as f:
        f.write(js)


if __name__ == "__main__":
    main()
