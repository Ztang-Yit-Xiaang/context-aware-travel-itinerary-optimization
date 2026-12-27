import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// These contract fixtures inject fake clocks, network replies and UI controls
// into otherwise private functions. Read the actual module under test and
// address declarations by name, independent of their neighbours or file order.
const entry = fileURLToPath(new URL("../../src/itinerary_system/product_app/static/js/app.js", import.meta.url));

export function clientSourcesAt(entryPath = entry) {
  const directory = dirname(resolve(entryPath));
  function browserModule(name) {
    return readFileSync(name === "app" ? entryPath : resolve(directory, name + ".js"), "utf8").replace(/\r\n/g, "\n");
  }

  function body(name) {
    const text = browserModule(name)
      .replace(/^import \{[^}]+\} from "[^"]+";[ \n]*/gm, "")
      .replace(/^export \{[^}]+\};\s*$/m, "");
    if (!text.startsWith("export function create")) return text;
    return text.replace(/^export function create\w+\(\{[^}]*\}\) \{\n/, "")
      .replace(/\n  return \{[^{}]+\};\n\}\s*$/, "\n").replace(/^  /gm, "");
  }

  function browserCode(...names) {
    return names.map(body).join("\n");
  }

  function declarations(module, ...names) {
    const text = body(module);
    // Destructured module bindings also end the previous declaration. Do not
    // execute the next factory when a test requests only the preceding binding.
    const matches = [...text.matchAll(/^(?:(?:async )?function|let|const) (?:([\w$]+)\b|[{[])/gm)];
    return names.map(name => {
      const index = matches.findIndex(match => match[1] === name);
      if (index < 0) throw new Error(module + ".js has no declaration of " + name);
      return text.slice(matches[index].index, matches[index + 1]?.index).trimEnd() + "\n";
    }).join("");
  }

  function previewValidators() {
    return browserCode(
      "draft-rules", "data-integrity", "day-order", "schedule-validation", "window-validation",
      "geography-validation", "role-validation", "route-validation", "planning-validation",
      "execution-validation", "preview-validation",
    );
  }
  return { browserModule, browserCode, declarations, previewValidators };
}

export const { browserModule, browserCode, declarations, previewValidators } = clientSourcesAt();
