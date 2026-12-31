// POST /api/games — create a new network game.
//
// The creator takes the South seat; the North seat's link is for sharing.
// Raw bearer tokens are returned exactly once, here — afterwards only
// their hashes live in the game record.
//
// Optional JSON body: { name } — the creator's display name. A missing
// or malformed body just means no name; creating a game never fails
// over it.

import { createNetGame, gameLink, getGameStore } from "@/lib/net/games";

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    name?: unknown;
  } | null;
  const creatorName = typeof body?.name === "string" ? body.name : null;

  const { record, tokens } = createNetGame(creatorName);
  const store = getGameStore();
  await store.create(record);

  return Response.json(
    {
      gameId: record.gameId,
      yourSeat: "south",
      yourLink: gameLink(record.gameId, tokens.south),
      inviteLink: gameLink(record.gameId, tokens.north),
      version: record.version,
    },
    { status: 201 },
  );
}
