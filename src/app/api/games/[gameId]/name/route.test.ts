import { describe, expect, it } from "vitest";

import {
  createApiGame,
  installRouteEnv,
  jsonOf,
  paramsFor,
  postRequest,
} from "@/lib/net/route-test-helpers";
import { getGameStore } from "@/lib/net/games";

import { GET as stateGet } from "../state/route";
import { POST } from "./route";

// Display names (head-to-head phase 1): POST /api/games/[gameId]/name
// by direct import, plus the names riding on the state poll.

installRouteEnv();

function nameRequest(gameId: string, token: string, name: unknown) {
  return postRequest(
    `http://test/api/games/${gameId}/name?t=${token}`,
    { name },
  );
}

describe("POST /api/games/[gameId]/name", () => {
  it("sets the caller's name and returns both seats' names", async () => {
    const game = await createApiGame("David");
    const res = await POST(
      nameRequest(game.gameId, game.northToken, "Sam"),
      paramsFor(game.gameId),
    );
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.ok).toBe(true);
    expect(body.names).toEqual({ north: "Sam", south: "David" });

    const stored = await getGameStore().load(game.gameId);
    expect(stored!.seats.north.name).toBe("Sam");
    expect(stored!.seats.south.name).toBe("David");
  });

  it("shows names on the opponent's state poll, changed or not", async () => {
    const game = await createApiGame("David");
    await POST(
      nameRequest(game.gameId, game.northToken, "Sam"),
      paramsFor(game.gameId),
    );

    const poll = await stateGet(
      new Request(
        `http://test/api/games/${game.gameId}/state?t=${game.southToken}`,
      ),
      paramsFor(game.gameId),
    );
    const body = await jsonOf(poll);
    expect(body.names).toEqual({ north: "Sam", south: "David" });

    // The light unchanged shape carries names too.
    const again = await stateGet(
      new Request(
        `http://test/api/games/${game.gameId}/state?t=${game.southToken}&version=${body.version}`,
      ),
      paramsFor(game.gameId),
    );
    const light = await jsonOf(again);
    expect(light.changed).toBe(false);
    expect(light.names).toEqual({ north: "Sam", south: "David" });
  });

  it("clears the name back to null on a blank post", async () => {
    const game = await createApiGame("David");
    const res = await POST(
      nameRequest(game.gameId, game.southToken, "   "),
      paramsFor(game.gameId),
    );
    const body = await jsonOf(res);
    expect(body.names.south).toBeNull();
    const stored = await getGameStore().load(game.gameId);
    expect(stored!.seats.south.name).toBeNull();
  });

  it("does not bump the version when the name is unchanged", async () => {
    const game = await createApiGame("David");
    const before = await getGameStore().load(game.gameId);
    const res = await POST(
      nameRequest(game.gameId, game.southToken, "David"),
      paramsFor(game.gameId),
    );
    const body = await jsonOf(res);
    expect(body.version).toBe(before!.version);
    const after = await getGameStore().load(game.gameId);
    expect(after!.version).toBe(before!.version);
  });

  it("caps an overlong name", async () => {
    const game = await createApiGame();
    const res = await POST(
      nameRequest(game.gameId, game.southToken, "x".repeat(40)),
      paramsFor(game.gameId),
    );
    const body = await jsonOf(res);
    expect(body.names.south).toBe("x".repeat(24));
  });

  it("rejects a bad token and an unknown game", async () => {
    const game = await createApiGame();
    const bad = await POST(
      nameRequest(game.gameId, "not-a-token", "Sam"),
      paramsFor(game.gameId),
    );
    expect(bad.status).toBe(401);

    const missing = await POST(
      nameRequest("no-such-game", game.southToken, "Sam"),
      paramsFor("no-such-game"),
    );
    expect(missing.status).toBe(404);
  });
});
