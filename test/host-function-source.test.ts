import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { Host, Runtime, toBytes } from "../src/effect/index.js"

// A host function made with `functions: "source"` gets each program function in its arguments as its source text,
// the string `Function.prototype.toString` gives; the runtime's `translate.functions` still applies to every other one.

const run = (code: string, globals: Record<string, unknown>, translate?: Runtime.Translate) =>
  Effect.runPromise(Runtime.make({ globals: () => globals, ...(translate && { translate }) }).execute(code))

const received = () => {
  const calls: Array<ReadonlyArray<unknown>> = []
  return { calls, record: (args: ReadonlyArray<unknown>) => void calls.push(args) }
}

describe("Host.fn functions: source", () => {
  test("gets a program function as its source text, where another host function drops it", async () => {
    const define = received()
    const other = received()
    const outcome = await run(
      `
        define({ name: "double", run: async (input) => { return input.days * 2 } })
        other({ name: "double", run: async (input) => { return input.days * 2 } })
        return "done"
      `,
      { define: Host.fn(define.record, { functions: "source" }), other: Host.fn(other.record) },
      { functions: "drop", promises: "await" },
    )
    expect(outcome).toMatchObject({ ok: true, value: "done" })
    expect(define.calls).toEqual([[{ name: "double", run: "async (input) => { return input.days * 2 }" }]])
    expect(other.calls).toEqual([[{ name: "double" }]])
  })

  test("converts functions anywhere in the arguments, of every kind", async () => {
    const define = received()
    const outcome = await run(
      `
        function declared(a) { return a }
        class A { m() { return 1 } }
        const o = { m(x) { return x } }
        const bound = declared.bind(null)
        const f = () => 1
        f.toString = () => "replaced"
        define(declared, [x => x, [A]], { o: o.m, nested: { deep: new A().m } }, new Map([["k", f]]), new Set([bound]))
        define(Math.max, lookup)
        return "done"
      `,
      { define: Host.fn(define.record, { functions: "source" }), lookup: Host.fn(() => 1) },
    )
    expect(outcome).toMatchObject({ ok: true })
    expect(define.calls).toEqual([
      [
        "function declared(a) { return a }",
        ["x => x", ["class A { m() { return 1 } }"]],
        { o: "m(x) { return x }", nested: { deep: "m() { return 1 }" } },
        new Map([["k", "() => 1"]]),
        new Set(["function bound declared() { [native code] }"]),
      ],
      ["function max() { [native code] }", "function lookup() { [native code] }"],
    ])
  })

  test("doesn't depend on the runtime's translation, which still fails other calls by default", async () => {
    const define = received()
    const outcome = await run(
      `
        define(() => 1)
        let error
        try { other(() => 1) } catch (e) { error = e.message }
        return error
      `,
      { define: Host.fn(define.record, { functions: "source" }), other: Host.fn(() => 1) },
    )
    expect(define.calls).toEqual([["() => 1"]])
    expect(outcome).toMatchObject({
      ok: true,
      value: "Argument 1 to other contains a function, which cannot be passed to the host.",
    })
  })

  test("with takesFunctions, a function from a result still crosses back as itself", async () => {
    const read = () => "called"
    const seen: Array<unknown> = []
    const outcome = await run(
      `
        const opened = open()
        take({ read: opened.read, run: () => 2 })
        return "done"
      `,
      {
        open: Host.fn(() => ({ read })),
        take: Host.fn(([input]) => void seen.push(input.read === read, input.run), {
          functions: "source",
          takesFunctions: true,
        }),
      },
    )
    expect(outcome).toMatchObject({ ok: true })
    expect(seen).toEqual([true, "() => 2"])
  })

  test("works for async functions, whose call is queued with the text", async () => {
    const define = received()
    const outcome = await run(
      `
        await define(async function go() { return 1 })
        return "done"
      `,
      { define: Host.fn(define.record, { type: "async", functions: "source" }) },
    )
    expect(outcome).toMatchObject({ ok: true })
    expect(define.calls).toEqual([["async function go() { return 1 }"]])
  })

  test("gives the text of a function made before a suspend, in the run resumed in a fresh runtime", async () => {
    let called!: () => void
    const reached = new Promise<void>((done) => (called = done))
    const define = received()
    const globals = (pause: Host.Fn) => () => ({ pause, define: Host.fn(define.record, { functions: "source" }) })
    const program = Runtime.make({
      globals: globals(
        Host.fn(
          () =>
            Effect.promise(() => {
              called()
              return new Promise<number>(() => {})
            }),
          { type: "async", idempotent: true },
        ),
      ),
    }).program(`
      const keep = async (input) => { return input.days * 2 }
      await pause()
      define({ run: keep })
      return "done"
    `)
    const fiber = Effect.runFork(program.run())
    await reached
    await Bun.sleep(10)
    const suspended = await Effect.runPromise(program.suspend())
    await Effect.runPromise(Fiber.interrupt(fiber))
    if (suspended.ok !== "suspended") throw new Error(`expected a suspended run, got ${JSON.stringify(suspended)}`)
    const resumed = await Effect.runPromise(
      Runtime.make({ globals: globals(Host.fn(() => 0, { type: "async", idempotent: true })) })
        .resume(toBytes(suspended.state))
        .run(),
    )
    expect(resumed).toMatchObject({ ok: true, value: "done" })
    expect(define.calls).toEqual([[{ run: "async (input) => { return input.days * 2 }" }]])
  })
})
