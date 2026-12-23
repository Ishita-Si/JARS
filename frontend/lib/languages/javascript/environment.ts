export type BindingKind = "var" | "let" | "const" | "param" | "builtin" | "hidden";

interface Binding {
  value: unknown;
  kind: BindingKind;
}

/**
 * One lexical scope (global, function body, block, loop). Scopes chain via
 * `parent`; identifier lookups walk the chain, which gives correct closures
 * and shadowing. `isFunctionScope` marks where `var` declarations land.
 */
export class Environment {
  private vars = new Map<string, Binding>();

  constructor(
    readonly parent: Environment | null = null,
    readonly label = "block",
    readonly isFunctionScope = false
  ) {}

  define(name: string, value: unknown, kind: BindingKind): void {
    this.vars.set(name, { value, kind });
  }

  lookup(name: string): Binding | undefined {
    let env: Environment | null = this;
    while (env) {
      const b = env.vars.get(name);
      if (b) return b;
      env = env.parent;
    }
    return undefined;
  }

  /** Nearest enclosing function (or global) scope — where `var` declarations live. */
  functionScope(): Environment {
    let env: Environment = this;
    while (!env.isFunctionScope && env.parent) env = env.parent;
    return env;
  }

  /** Bindings declared directly in this scope that should be shown to the user. */
  visibleEntries(): [string, unknown][] {
    const out: [string, unknown][] = [];
    for (const [k, b] of this.vars) if (b.kind !== "builtin" && b.kind !== "hidden") out.push([k, b.value]);
    return out;
  }
}
