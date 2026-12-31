// POST /api/games/[gameId]/name — set (or clear) your display name.
//
// Body: { name } — cleaned server-side; blank clears back to the
// North/South fallback. No feed event: the version bump alone makes
// the opponent's next poll pick the new name up. Re-posting the name
// you already have is a no-op that doesn't bump the version.

import { authenticateGameRequest } from "@/lib/net/auth";
import {
  cleanDisplayName,
  getGameStore,
  maybeAutoPlaceSetup,
  sanitizeForNetPlayer,
} from "@/lib/net/games";
import type { GameRecord } from "@/lib/net/store";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ gameId: string }> },
) {
  const { gameId } = await params;
  const token = new URL(request.url).searchParams.get("t");

  const auth = await authenticateGameRequest(gameId, token);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  const store = getGameStore();
  let { record } = auth.ctx;
  const { seat } = auth.ctx;

  const auto = maybeAutoPlaceSetup(record);
  if (auto.changed && (await store.save(auto.record, record.version))) {
    record = { ...auto.record, version: record.version + 1 };
  }

  const body = (await request.json().catch(() => null)) as {
    name?: unknown;
  } | null;
  const name = cleanDisplayName(body?.name);

  if (name !== record.seats[seat].name) {
    const updated: GameRecord = {
      ...record,
      seats: {
        ...record.seats,
        [seat]: { ...record.seats[seat], name },
      },
    };
    if (!(await store.save(updated, record.version))) {
      return Response.json({ error: "version-conflict" }, { status: 409 });
    }
    record = { ...updated, version: record.version + 1 };
  }

  return Response.json({
    ok: true,
    version: record.version,
    state: sanitizeForNetPlayer(record.state, seat),
    events: [],
    names: {
      north: record.seats.north.name,
      south: record.seats.south.name,
    },
  });
}
