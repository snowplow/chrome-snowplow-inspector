import { afterEach, describe, expect, test } from "@jest/globals";
import { act, cleanup, render, screen } from "@testing-library/preact";

import { h } from "preact";

import { SDJValue } from ".";
import type { Resolver } from "../../../ts/iglu";

const event = {
  schema: "iglu:com.acme/page/jsonschema/1-0-0",
  data: { title: "Home" },
};

/** a resolver whose lookup stays open until the test settles it */
const pendingResolver = () => {
  let fail: () => void = () => {};
  const resolver = {
    resolve: () =>
      new Promise((_, reject) => {
        fail = () => reject();
      }),
  } as unknown as Resolver;
  return { resolver, fail: () => fail() };
};

describe("SDJValue", () => {
  afterEach(cleanup);

  test("shows Loading until the schema lookup answers", async () => {
    const { resolver, fail } = pendingResolver();

    const { container } = render(<SDJValue obj={event} resolver={resolver} />);

    expect(screen.getByText("Loading…")).toBeDefined();
    expect(container.querySelector(".iglu--loading")).not.toBeNull();
    expect(screen.queryByText("Unrecognised")).toBeNull();

    await act(async () => fail());

    expect(await screen.findByText("Unrecognised")).toBeDefined();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});
