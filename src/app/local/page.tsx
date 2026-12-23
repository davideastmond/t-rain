"use client";

// The setup screen — Step 4 turns the board preview into the first phase
// of an actual game.
//
// You play one side (South by default; rematches swap seats) against a
// CPU opponent whose setup is auto-placed by the engine and whose traps
// you never see — the page enforces that by simply never handing the
// CPU's untriggered traps to the Board component. All placement rules come from the engine
// (src/lib/game/setup.ts): this page asks it "may this go here?" on every
// click and shows the reason when the answer is no, so the UI and the
// rules can never drift apart.
//
// Step 5 adds play: once both sides are set up, the current player clicks
// one of their pieces and steps it tile by tile (src/lib/game/movement.ts).
// Play is hotseat-style for now — both sides move on this screen, and trap
// visibility follows whose turn it is, the same filter an online client
// would apply.
//
// Step 7 adds a CPU opponent: when enabled, the CPU's turns are played by a
// greedy heuristic (src/lib/game/cpu.ts) that only ever sees the sanitized
// per-player view — the CPU's untriggered traps stay hidden from you, and it
// can't see yours.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";

import Board, { tileKey } from "@/components/Board";
import SetupTray, { type SetupMode } from "@/components/SetupTray";
import { sanitizeForPlayer } from "@/lib/game/cpu";
import {
  chooseDifficultyAction,
  chooseDifficultySetup,
  CPU_DIFFICULTIES,
  type CpuDifficulty,
} from "@/lib/game/difficulty";
import {
  CHARACTERS,
  EXTRA_STEPS_POINTS,
  MAX_NEUTRAL_TRAPS,
  MAX_POINTS_PER_PIECE_PER_TURN,
  MOVEMENT_POINTS_PER_TURN,
  NERF_POOL_COST,
  NERF_TOKEN_CAP,
  NEUTRAL_ROW,
  PICKUP_POWER_COST,
  PIECES_PER_PLAYER,
  PIECES_TO_WIN,
  TRAPS_PER_PLAYER,
} from "@/lib/game/constants";
import {
  playerLabel,
  PICKUP_POWER_ERROR_MESSAGES,
  SETUP_ERROR_MESSAGES,
  NERF_ERROR_MESSAGES,
  MOVE_ERROR_MESSAGES as SHARED_MOVE_ERROR_MESSAGES,
} from "@/lib/game/messages";
import {
  endTurn,
  findDrownedPiece,
  getPiece,
  legalStepTargets,
  movePieceStep,
  pieceAt,
  type MoveError,
} from "@/lib/game/movement";
import { applyNerf, nerfTargets } from "@/lib/game/nerf";
import { BIOME_PALETTES, PLAYER_COLORS } from "@/lib/game/palettes";
import {
  applyPickupTrap,
  applyTerraform,
  placePickup,
} from "@/lib/game/pickups";
import {
  isMuted,
  playSound,
  playStepSounds,
  setMuted,
  soundForStepOutcome,
  subscribeMuted,
} from "@/lib/sound";
import {
  ALL_CHARACTERS,
  applySetup,
  canPlacePieceAt,
  canPlaceTrapAt,
  createGame,
  fillSetupDraft,
  isInPieceZone,
  isInTrapZone,
  otherPlayer,
} from "@/lib/game/setup";
import { suggestChokeTraps } from "@/lib/game/setup-choke";
import {
  dailyKey,
  dailySeed,
  dailyStreak,
  EMPTY_DAILY,
  getDailySnapshot,
  getTodaySnapshot,
  recordDaily,
  saveDaily,
  seedDailyKey,
  subscribeDaily,
  subscribeToday,
} from "@/lib/daily";
import {
  EMPTY_LADDER,
  emptyRecord,
  getLadderSnapshot,
  recordResult,
  saveLadder,
  subscribeLadder,
  type LadderRecord,
} from "@/lib/ladder";
import {
  type CharacterId,
  type GameState,
  type MysteryBoxOutcome,
  type Pickup,
  type PickupPowerKind,
  type Piece,
  type PlayerId,
  type Position,
  type Trap,
} from "@/lib/game/types";

const FIRST_SEED = 42;
/** Pause between CPU steps so its turn is watchable, not instantaneous. */
const CPU_STEP_DELAY_MS = 350;

// In hotseat mode the not-your-turn error means you clicked the other
// player's piece, so it gets a more specific message than the default.
const MOVE_ERROR_MESSAGES: Record<MoveError, string> = {
  ...SHARED_MOVE_ERROR_MESSAGES,
  "not-your-turn": "That piece belongs to the other player.",
};

/** Narration for a mystery box collection (the booby trap is narrated
    with the eliminations instead, so it isn't handled here). */
function boxMessage(who: string, box: MysteryBoxOutcome): string {
  switch (box) {
    case "extra-steps":
      return `🎁 ${who} opened a mystery box: +${EXTRA_STEPS_POINTS} free steps this turn!`;
    case "bridge":
      return `🎁 ${who} opened a mystery box: 🌉 a bridge! It can cross one water tile.`;
    case "trap-sense":
      return `🎁 ${who} opened a mystery box: 🔍 trap sense! Nearby traps are revealed to it this turn.`;
    case "shield":
      return `🎁 ${who} opened a mystery box: 🛡️ shield! It eats the next trap or nerf.`;
    case "booby-trap":
      return `🎁 ${who} opened a mystery box — 💥 booby trap!`;
  }
}

/**
 * The trap-sense addendum to a step's message: what the step just
 * revealed to the moving player (POWERUPS_SPEC.md §6). Only ever used
 * for the human player's own steps — the CPU's reveals are its private
 * knowledge and are never narrated on this screen.
 */
function revealNote(revealed: Position[]): string {
  if (revealed.length === 0) return "";
  if (revealed.length === 1) {
    const p = revealed[0];
    return ` 🔍 Trap sense revealed a trap at (${p.x}, ${p.y}) — it's still live!`;
  }
  return ` 🔍 Trap sense revealed ${revealed.length} traps — they're still live!`;
}

/** Plain words for a pickup power kind, for messages and the recap. */
function pickupPowerLabel(kind: PickupPowerKind): string {
  return kind === "trap" ? "extra trap" : "terraform";
}

/** Narration for a pickup power collection (collector only online; the
    local banner is shared-screen, so hotseat players see it too). */
function pickupMessage(who: string, kind: PickupPowerKind): string {
  return kind === "trap"
    ? `✨ ${who} found a pickup power: an extra trap! Place it anywhere this turn (${PICKUP_POWER_COST} pts).`
    : `✨ ${who} found a pickup power: terraform! Turn a water or forest tile into plains this turn (${PICKUP_POWER_COST} pts).`;
}

/** Post-game recap line for an unclaimed pickup, if one remains. */
function unclaimedPickupNote(pickups: Pickup[]): string | null {
  if (pickups.length === 0) return null;
  const [pickup] = pickups;
  return `An unclaimed ${pickupPowerLabel(pickup.kind)} pickup sat at (${pickup.position.x}, ${pickup.position.y}).`;
}

/** "3–7 · win streak W2 · best W4" — the streak parts only when they
    say something (a lone W1 best is noise). */
function ladderSummary(record: LadderRecord): string {
  const parts = [`${record.wins}–${record.losses}`];
  if (record.streak > 0) parts.push(`win streak W${record.streak}`);
  if (record.bestStreak > 1) parts.push(`best W${record.bestStreak}`);
  return parts.join(" · ");
}

export default function LocalGamePage() {
  const [seedText, setSeedText] = useState(String(FIRST_SEED));
  const [game, setGame] = useState<GameState>(() => createGame(FIRST_SEED));
  const [mode, setMode] = useState<SetupMode>("pieces");
  const [selectedCharacter, setSelectedCharacter] =
    useState<CharacterId>("cat");
  const [draftPieces, setDraftPieces] = useState<
    Partial<Record<CharacterId, Position>>
  >({});
  const [draftTraps, setDraftTraps] = useState<Position[]>([]);
  /** Draft snapshot from before the last bulk fill/suggest, for Undo. */
  const [preBulkDraft, setPreBulkDraft] = useState<{
    pieces: Partial<Record<CharacterId, Position>>;
    traps: Position[];
  } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [selectedPieceId, setSelectedPieceId] = useState<string | null>(null);
  /** Nerf targeting mode: red highlights, clicks execute nerfs. */
  const [nerfArmed, setNerfArmed] = useState(false);
  const [powerArmed, setPowerArmed] = useState<PickupPowerKind | null>(null);
  const [turnCount, setTurnCount] = useState(0);
  // Bumps on every new game so piece markers remount instead of animating
  // from the previous game's positions.
  const [gameId, setGameId] = useState(0);
  const [cpuMode, setCpuMode] = useState(true);
  const [difficulty, setDifficulty] = useState<CpuDifficulty>("normal");
  /** Which seat you play: South by default, swapped by every rematch. */
  const [humanSeat, setHumanSeat] = useState<PlayerId>("south");
  const cpuSeat: PlayerId = otherPlayer(humanSeat);
  /** Local ladder (this browser only), read through the external store
      so the server snapshot (empty) and the stored record never
      disagree at hydration — same pattern as the mute preference. */
  const ladder = useSyncExternalStore(
    subscribeLadder,
    getLadderSnapshot,
    () => EMPTY_LADDER,
  );
  /** Daily-board record (this browser only), same external-store
      pattern as the ladder. */
  const daily = useSyncExternalStore(
    subscribeDaily,
    getDailySnapshot,
    () => EMPTY_DAILY,
  );
  /** Game instance the ladder already recorded, so a finished game
      counts exactly once however often the page re-renders. */
  const recordedForRef = useRef<number | null>(null);
  // Sound on by default; the persisted preference takes over after
  // hydration (the server snapshot is always "on", so no mismatch).
  const muted = useSyncExternalStore(subscribeMuted, isMuted, () => false);
  function toggleMute() {
    setMuted(!muted);
  }
  /** Win/lose stinger for a finished game, delayed so it lands after
      the step's own sound. In CPU mode the human is the human seat; in
      hotseat both sides are human, so any win celebrates. */
  const playGameEndSound = useCallback(
    (state: GameState) => {
      if (state.phase !== "finished" || !state.winner) return;
      const winner = state.winner;
      window.setTimeout(() => {
        playSound(!cpuMode || winner === humanSeat ? "win" : "lose");
      }, 300);
    },
    [cpuMode, humanSeat],
  );

  const palette = BIOME_PALETTES[game.biome];
  const humanApplied = game.pieces.some((p) => p.owner === humanSeat);
  const inSetup = game.phase === "setup";
  const playing = game.phase === "playing";
  const finished = game.phase === "finished";
  const cpuTurn = cpuMode && playing && game.currentPlayer === cpuSeat;
  /** Today's daily board, read through the external store (null on the
      server — the prerender must not bake in a date). The Daily button
      highlights whenever the current game is today's seed. */
  const today = useSyncExternalStore(
    subscribeToday,
    getTodaySnapshot,
    () => null,
  );
  const onDailyBoard = today !== null && game.seed === today.seed;
  const todayResult = today ? daily[today.key] : undefined;
  const streak = today ? dailyStreak(daily, today.key) : 0;
  const selectedPiece = selectedPieceId
    ? getPiece(game, selectedPieceId)
    : undefined;

  // A finished CPU game records once, guarded by the game instance —
  // "Replay this board" reuses the seed, so the seed alone can't tell
  // two games apart. Hotseat games never count. A finished daily board
  // also records against the board's date (the first result locks the
  // day, so finishing after midnight still counts for that board);
  // future-dated seeds don't record.
  useEffect(() => {
    if (!finished || !cpuMode || !game.winner) return;
    if (recordedForRef.current === gameId) return;
    const winner = game.winner;
    recordedForRef.current = gameId;
    saveLadder(
      recordResult(getLadderSnapshot(), difficulty, winner === humanSeat),
    );
    const dailyDateKey = seedDailyKey(game.seed);
    if (dailyDateKey && dailyDateKey <= dailyKey(new Date())) {
      const current = getDailySnapshot();
      const next = recordDaily(current, dailyDateKey, winner === humanSeat);
      if (next !== current) saveDaily(next);
    }
  }, [
    finished,
    cpuMode,
    game.winner,
    game.seed,
    gameId,
    difficulty,
    humanSeat,
  ]);

  const draftPieceCount = Object.keys(draftPieces).length;
  const neutralTrapCount = draftTraps.filter((p) => p.y === NEUTRAL_ROW).length;
  const setupComplete =
    draftPieceCount === PIECES_PER_PLAYER &&
    draftTraps.length === TRAPS_PER_PLAYER;
  const draftEmpty = draftPieceCount === 0 && draftTraps.length === 0;

  // What the board draws: your drafts while you are placing, the real game
  // pieces once applied. North's untriggered traps are filtered out here —
  // this one expression is the hidden-information rule.
  const displayPieces: Piece[] = useMemo(() => {
    if (humanApplied) return game.pieces;
    return ALL_CHARACTERS.filter((c) => draftPieces[c]).map((character) => ({
      id: `${humanSeat}-${character}`,
      character,
      owner: humanSeat,
      position: draftPieces[character]!,
      status: "active" as const,
      hasBridge: false,
      hasTrapSense: false,
      hasShield: false,
    }));
  }, [game.pieces, humanApplied, draftPieces, humanSeat]);

  // Whose eyes the board is drawn through. While waiting to start, you
  // (South) review your own setup. During hotseat play, visibility
  // follows the turn: the player to move sees their own hidden
  // information. Against the CPU, visibility is pinned to you — North's
  // secrets stay hidden all game.
  const visibleOwner: PlayerId =
    cpuMode || inSetup ? humanSeat : game.currentPlayer;

  const displayTraps: Trap[] = useMemo(() => {
    if (!humanApplied) {
      return draftTraps.map((position) => ({
        owner: humanSeat,
        position,
        triggered: false,
      }));
    }
    // The game is over: hidden information ends with it — every
    // untriggered trap is revealed on the board (post-game reveal).
    if (finished) return game.traps;
    // The viewer's own untriggered traps, every triggered trap (public
    // once fired), plus the opponent traps trap sense has revealed to
    // the viewer (POWERUPS_SPEC.md §6) — revealed ones stay visible for
    // the rest of the game, but only ever through the viewer's eyes:
    // in CPU mode the CPU's own reveals never leak into your board.
    const revealedKeys = new Set(game.revealedTraps[visibleOwner].map(tileKey));
    return game.traps.filter(
      (t) =>
        t.owner === visibleOwner ||
        t.triggered ||
        revealedKeys.has(tileKey(t.position)),
    );
  }, [game.traps, game.revealedTraps, visibleOwner, humanApplied, humanSeat, draftTraps, finished]);

  // Which of the drawn traps are there *because* trap sense revealed
  // them to the viewer — Board labels those "Revealed trap".
  const displayRevealedTrapKeys = useMemo(() => {
    // Post-game, the "revealed" set is the opponent's traps that were
    // hidden all game — the board labels them as post-game reveals.
    if (finished) {
      return new Set(
        game.traps
          .filter((t) => t.owner !== visibleOwner && !t.triggered)
          .map((t) => tileKey(t.position)),
      );
    }
    return new Set(game.revealedTraps[visibleOwner].map(tileKey));
  }, [game.revealedTraps, game.traps, visibleOwner, finished]);

  // Tiles the current mode may legally use light up. Computed by asking
  // the engine about every candidate tile — no placement rule is repeated
  // in this file.
  const highlighted = useMemo(() => {
    const keys = new Set<string>();

    // During play, highlight where the selected piece may step — straight
    // from the engine's legalStepTargets, so the glow *is* the rule set.
    if (playing) {
      if (selectedPieceId) {
        for (const target of legalStepTargets(game, selectedPieceId)) {
          keys.add(tileKey(target));
        }
      }
      return keys;
    }
    if (humanApplied) return keys;

    if (mode === "pieces") {
      const others = ALL_CHARACTERS.filter(
        (c) => c !== selectedCharacter && draftPieces[c],
      ).map((c) => draftPieces[c]!);
      for (const tile of game.tiles) {
        if (!isInPieceZone(humanSeat, tile.position)) continue;
        if (canPlacePieceAt(game, humanSeat, tile.position, others).ok) {
          keys.add(tileKey(tile.position));
        }
      }
    } else {
      for (const tile of game.tiles) {
        if (!isInTrapZone(humanSeat, tile.position)) continue;
        if (canPlaceTrapAt(game, humanSeat, tile.position, draftTraps).ok) {
          keys.add(tileKey(tile.position));
        }
      }
    }
    return keys;
  }, [
    game,
    mode,
    selectedCharacter,
    selectedPieceId,
    draftPieces,
    draftTraps,
    humanApplied,
    humanSeat,
    playing,
  ]);

  // Red targets for the nerf toggle — straight from the engine's
  // nerfTargets, so the glow *is* the rule set. Only while armed on a
  // human turn.
  const dangerHighlighted = useMemo(() => {
    const keys = new Set<string>();
    if (playing && nerfArmed && !cpuTurn) {
      for (const target of nerfTargets(game, game.currentPlayer)) {
        keys.add(tileKey(target.position));
      }
    }
    return keys;
  }, [game, playing, nerfArmed, cpuTurn]);

  function newGame(nextSeed: number) {
    setGame(createGame(nextSeed));
    setSeedText(String(nextSeed));
    setDraftPieces({});
    setDraftTraps([]);
    setSelectedCharacter("cat");
    setMode("pieces");
    setNerfArmed(false);
    setPowerArmed(null);
    setMessage(null);
    setSelectedPieceId(null);
    setTurnCount(0);
    setGameId((id) => id + 1);
  }

  /** Rematch from the game-over screen: a fresh game with seats swapped,
      so a series alternates the stronger South seat and the weaker North
      one (the battle lab measured North as the weaker seat). */
  function rematch(nextSeed: number) {
    setHumanSeat((seat) => otherPlayer(seat));
    newGame(nextSeed);
  }

  /** Clear the shown tier's record (local only — nothing leaves the browser). */
  function resetLadderTier() {
    saveLadder({ ...getLadderSnapshot(), [difficulty]: emptyRecord() });
  }

  function onSeedSubmit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = Number.parseInt(seedText, 10);
    if (Number.isFinite(parsed)) newGame(parsed);
  }

  function handleTileClick(position: Position) {
    if (humanApplied || playing) return;
    setMessage(null);

    if (mode === "pieces") {
      // Clicking a placed piece picks it back up.
      const placed = ALL_CHARACTERS.find((c) => {
        const p = draftPieces[c];
        return p && p.x === position.x && p.y === position.y;
      });
      if (placed) {
        setDraftPieces((prev) => {
          const next = { ...prev };
          delete next[placed];
          return next;
        });
        setSelectedCharacter(placed);
        playSound("place");
        return;
      }
      const others = ALL_CHARACTERS.filter(
        (c) => c !== selectedCharacter && draftPieces[c],
      ).map((c) => draftPieces[c]!);
      const check = canPlacePieceAt(game, humanSeat, position, others);
      if (!check.ok) {
        setMessage(SETUP_ERROR_MESSAGES[check.error]);
        playSound("invalid");
        return;
      }
      const nextDraft = { ...draftPieces, [selectedCharacter]: position };
      playSound("place");
      setDraftPieces(nextDraft);
      // Advance to the next unplaced character so placing all 15 is
      // click-click-click without touching the tray.
      const nextUnplaced = ALL_CHARACTERS.find((c) => !nextDraft[c]);
      if (nextUnplaced) setSelectedCharacter(nextUnplaced);
      return;
    }

    // Traps mode: clicking toggles.
    const existing = draftTraps.some(
      (p) => p.x === position.x && p.y === position.y,
    );
    if (existing) {
      setDraftTraps((prev) =>
        prev.filter((p) => !(p.x === position.x && p.y === position.y)),
      );
      playSound("place");
      return;
    }
    const check = canPlaceTrapAt(game, humanSeat, position, draftTraps);
    if (!check.ok) {
      setMessage(SETUP_ERROR_MESSAGES[check.error]);
      playSound("invalid");
      return;
    }
    playSound("place");
    setDraftTraps((prev) => [...prev, position]);
  }

  function applyMine() {
    const placements = ALL_CHARACTERS.map((character) => ({
      character,
      position: draftPieces[character]!,
    }));
    const result = applySetup(game, humanSeat, placements, draftTraps);
    if (!result.ok) {
      setMessage(SETUP_ERROR_MESSAGES[result.error]);
      return;
    }
    setGame(result.state);
    setPreBulkDraft(null);
    setMessage("Your setup is locked in. Start the game when you're ready.");
  }

  /**
   * Auto-place the rest: fill the draft's missing pieces and traps at
   * random, keeping everything placed by hand. The draft stays a draft,
   * so the player can undo the fill or keep editing before locking in.
   */
  function fillMine() {
    setPreBulkDraft({ pieces: draftPieces, traps: draftTraps });
    const filled = fillSetupDraft(game, humanSeat, draftPieces, draftTraps);
    setDraftPieces(filled.pieces);
    setDraftTraps(filled.traps);
    playSound("place");
    setMessage(
      draftEmpty
        ? "Auto-placed — lock in when you're happy with it, or Undo to start over."
        : "Auto-placed the rest — your pieces and traps stay where you put them.",
    );
  }

  /** Restore the draft from before the last bulk fill/suggest. */
  function undoBulk() {
    if (!preBulkDraft) return;
    setDraftPieces(preBulkDraft.pieces);
    setDraftTraps(preBulkDraft.traps);
    setPreBulkDraft(null);
    setMessage("Undone — back to your draft.");
  }

  /**
   * Suggest a trap layout: the choke ranking's traps for the pieces
   * placed so far. Replaces the draft traps (Undo brings them back);
   * pieces are untouched.
   */
  function suggestTrapsMine() {
    setPreBulkDraft({ pieces: draftPieces, traps: draftTraps });
    const piecePositions = ALL_CHARACTERS.filter((c) => draftPieces[c]).map(
      (c) => draftPieces[c]!,
    );
    setDraftTraps(suggestChokeTraps(game, humanSeat, piecePositions));
    playSound("place");
    setMessage(
      "Suggested trap spots on the board's narrow crossings — Undo brings back your traps.",
    );
  }

  function startGame() {
    // North's setup comes from the selected difficulty tier (Normal:
    // auto-placed; Hard: choke-point traps) — its traps stay hidden
    // because displayTraps never includes them.
    const result = chooseDifficultySetup(difficulty, game, cpuSeat);
    if (!result.ok) {
      setMessage(SETUP_ERROR_MESSAGES[result.error]);
      return;
    }
    // The setup→playing flip is when the pickup is placed: only now is
    // the trap/box layout final, so exclusions can be checked. A failed
    // placement (essentially impossible) just means no pickup this game.
    const placed = placePickup(result.state, Math.random);
    setGame(placed.state);
    playSound("start");
    setMessage(
      `${playerLabel(result.state.currentPlayer)} moves first — click one of their pieces, then a glowing tile to step.`,
    );
  }

  // --- Play (Step 5) --------------------------------------------------------

  /** Arm/disarm nerf targeting. Arming clears piece selection — the two
      modes share the board but never mix. */
  function toggleNerf() {
    if (nerfArmed) {
      setNerfArmed(false);
      setMessage(null);
      return;
    }
    const targets = nerfTargets(game, game.currentPlayer);
    if (targets.length === 0) {
      setMessage(
        "No valid nerf targets — an enemy piece must stand next to one of yours.",
      );
      return;
    }
    setSelectedPieceId(null);
    setPowerArmed(null);
    setNerfArmed(true);
    setMessage("⚡ Nerf armed — tap a red-highlighted enemy piece.");
  }

  /** Arm/disarm a held pickup power's targeting mode. Like nerf, but
      with no board highlight: anywhere-targeting would light up most
      of the board, so the banner explains and clicks are validated
      with messages instead. */
  function togglePower(kind: PickupPowerKind) {
    if (powerArmed === kind) {
      setPowerArmed(null);
      setMessage(null);
      return;
    }
    if (!game.heldPowers[game.currentPlayer].includes(kind)) {
      setMessage("You don't hold that power right now.");
      return;
    }
    setSelectedPieceId(null);
    setNerfArmed(false);
    setPowerArmed(kind);
    setMessage(
      kind === "trap"
        ? "💣 Extra trap armed — tap any tile to place it (3 pts). It stays hidden until something steps on it."
        : "🌍 Terraform armed — tap a water or forest tile to turn it into plains (3 pts).",
    );
  }

  function handlePlayClick(position: Position) {
    if (!playing) return;

    // Nerf targeting mode: every click is a nerf attempt on the piece
    // under the cursor (or an invalid-target error when there is none).
    if (nerfArmed) {
      const clicked = pieceAt(game, position);
      const result = applyNerf(
        game,
        game.currentPlayer,
        clicked ? clicked.id : "",
      );
      if (!result.ok) {
        setMessage(NERF_ERROR_MESSAGES[result.error]);
        return;
      }
      setGame(result.state);
      playSound("nerf");
      playGameEndSound(result.state);
      setNerfArmed(false);
      setSelectedPieceId(null);
      const victim = getPiece(game, result.outcome.eliminatedPieceId)!;
      const who = `${CHARACTERS[victim.character].emoji} ${playerLabel(victim.owner)} ${CHARACTERS[victim.character].label}`;
      setMessage(
        result.state.phase === "finished"
          ? `⚡ ${playerLabel(game.currentPlayer)}'s nerf eliminates ${who} — and that ends the game!`
          : `⚡ ${playerLabel(game.currentPlayer)}'s nerf eliminates ${who}!`,
      );
      return;
    }

    // Pickup power targeting mode: every click is a use attempt on the
    // tile under the cursor (or an invalid-target error when the tile
    // can't take it). A placed trap stays hidden; a terraform is
    // visible on the board itself.
    if (powerArmed) {
      const result =
        powerArmed === "trap"
          ? applyPickupTrap(game, game.currentPlayer, position)
          : applyTerraform(game, game.currentPlayer, position);
      if (!result.ok) {
        setMessage(PICKUP_POWER_ERROR_MESSAGES[result.error]);
        playSound("invalid");
        return;
      }
      setGame(result.state);
      playSound(powerArmed === "trap" ? "place" : "terraform");
      playGameEndSound(result.state);
      setPowerArmed(null);
      setSelectedPieceId(null);
      setMessage(
        powerArmed === "trap"
          ? `💣 ${playerLabel(game.currentPlayer)} placed an extra trap!`
          : `🌍 ${playerLabel(game.currentPlayer)} terraformed (${position.x}, ${position.y}) into plains!`,
      );
      return;
    }

    // Clicking one of the current player's pieces selects it — including
    // switching selection from another piece.
    const clicked = pieceAt(game, position);
    if (clicked && clicked.owner === game.currentPlayer) {
      setSelectedPieceId(clicked.id);
      setMessage(null);
      return;
    }

    if (!selectedPieceId || !selectedPiece) {
      setMessage(
        `Select one of ${playerLabel(game.currentPlayer)}'s pieces first.`,
      );
      return;
    }

    const result = movePieceStep(game, selectedPieceId, position);
    if (!result.ok) {
      setMessage(MOVE_ERROR_MESSAGES[result.error]);
      playSound("invalid");
      return;
    }
    setGame(result.state);
    playStepSounds(result.outcome);
    playGameEndSound(result.state);

    const who = `${CHARACTERS[selectedPiece.character].emoji} ${playerLabel(selectedPiece.owner)} ${CHARACTERS[selectedPiece.character].label}`;
    if (result.outcome.eliminated) {
      setSelectedPieceId(null);
      if (result.outcome.box === "booby-trap") {
        setMessage(
          result.state.phase === "finished"
            ? `${boxMessage(who, "booby-trap")} Eliminated — and that ends the game!`
            : `${boxMessage(who, "booby-trap")} It was eliminated!`,
        );
      } else {
        setMessage(
          result.state.phase === "finished"
            ? `💥 ${who} stepped on a trap — and that ends the game!`
            : `💥 ${who} stepped on a trap and was eliminated! The trap is now revealed.`,
        );
      }
    } else if (result.outcome.scored) {
      setSelectedPieceId(null);
      const earnedToken =
        result.state.nerfTokensPending[selectedPiece.owner] >
        game.nerfTokensPending[selectedPiece.owner];
      setMessage(
        (result.state.phase === "finished"
          ? `🎉 ${who} crossed — that's ${PIECES_TO_WIN}!`
          : `🎉 ${who} crossed! ${playerLabel(selectedPiece.owner)}: ${result.state.scores[selectedPiece.owner]}/${PIECES_TO_WIN}.${earnedToken ? " +1 ⚡ nerf token (usable next turn)." : ""}`) +
          (result.outcome.shieldBlocked
            ? ` 🛡️ Its shield absorbed the goal-row trap — the trap is spent.`
            : "") +
          revealNote(result.outcome.revealed),
      );
    } else if (result.outcome.shieldBlocked) {
      setMessage(
        `🛡️ ${who}'s shield absorbed the trap! The trap is spent.` +
          revealNote(result.outcome.revealed),
      );
    } else if (result.outcome.box) {
      setMessage(boxMessage(who, result.outcome.box) + revealNote(result.outcome.revealed));
    } else if (result.outcome.pickup) {
      // Collection can't coincide with a trap, a box, or scoring (the
      // placement exclusions), but it can coincide with trap-sense
      // reveals on the same step — so the note rides along.
      setMessage(
        pickupMessage(who, result.outcome.pickup) +
          revealNote(result.outcome.revealed),
      );
    } else if (result.outcome.revealed.length > 0) {
      setMessage(revealNote(result.outcome.revealed).trim());
    } else {
      setMessage(null);
    }
  }

  function handleEndTurn() {
    const result = endTurn(game);
    if (!result.ok) return;
    // A held power expires with the turn that collected it. The note
    // stays silent for a CPU turn — the CPU's held powers are its
    // private knowledge, like its trap-sense reveals.
    const expiredPowers = game.heldPowers[game.currentPlayer];
    const showExpiry =
      expiredPowers.length > 0 &&
      !(cpuMode && game.currentPlayer === cpuSeat);
    setGame(result.state);
    setSelectedPieceId(null);
    setNerfArmed(false);
    setPowerArmed(null);
    setTurnCount((count) => count + 1);
    const drowned = findDrownedPiece(game, result.state);
    if (drowned) playSound("drown");
    playGameEndSound(result.state);
    if (drowned) {
      const who = `${CHARACTERS[drowned.character].emoji} ${playerLabel(drowned.owner)} ${CHARACTERS[drowned.character].label}`;
      setMessage(
        result.state.phase === "finished"
          ? `🌊 ${who} drowned — it ended its turn on water, and that ends the game!`
          : `🌊 ${who} drowned — it ended its turn on water!`,
      );
      return;
    }
    setMessage(
      `${playerLabel(result.state.currentPlayer)}'s turn — ${MOVEMENT_POINTS_PER_TURN} fresh movement points.` +
        (showExpiry
          ? ` ${playerLabel(game.currentPlayer)}'s ${pickupPowerLabel(expiredPowers[0])} expired unused.`
          : ""),
    );
  }

  function handleBoardClick(position: Position) {
    if (playing) {
      // Your clicks do nothing while the CPU is mid-turn.
      if (!cpuTurn) handlePlayClick(position);
    } else if (!humanApplied) {
      handleTileClick(position);
    }
  }

  // The CPU plays North's turns for it, one step per tick so you can watch.
  // Each tick re-reads `game` from the closure (it's a dependency), applies
  // a single step from the CPU's sanitized view, and lets the re-render
  // schedule the next one. The timer is cancelled if you start a new game
  // mid-turn, and the loop stops on its own when the game finishes.
  useEffect(() => {
    if (!cpuTurn) return;
    const timer = window.setTimeout(() => {
      const action = chooseDifficultyAction(
        difficulty,
        sanitizeForPlayer(game, cpuSeat),
        cpuSeat,
      );
      if (!action) {
        const done = endTurn(game);
        if (done.ok) {
          setGame(done.state);
          setTurnCount((count) => count + 1);
          const drowned = findDrownedPiece(game, done.state);
          if (drowned) playSound("drown");
          playGameEndSound(done.state);
          if (drowned) {
            const who = `${CHARACTERS[drowned.character].emoji} ${playerLabel(cpuSeat)} ${CHARACTERS[drowned.character].label}`;
            setMessage(
              done.state.phase === "finished"
                ? `🌊 ${who} drowned — it ended its turn on water, and that ends the game!`
                : `🌊 ${who} drowned — it ended its turn on water!`,
            );
          } else {
            setMessage(`${playerLabel(cpuSeat)} (CPU) ends its turn.`);
          }
        }
        return;
      }
      if (action.kind === "nerf") {
        const result = applyNerf(game, cpuSeat, action.targetPieceId);
        if (!result.ok) {
          const done = endTurn(game);
          if (done.ok) {
            setGame(done.state);
            setTurnCount((count) => count + 1);
          }
          return;
        }
        setGame(result.state);
        playSound("nerf");
        playGameEndSound(result.state);
        setSelectedPieceId(null);
        const victim = getPiece(game, action.targetPieceId)!;
        const who = `${CHARACTERS[victim.character].emoji} ${CHARACTERS[victim.character].label}`;
        setMessage(
          result.state.phase === "finished"
            ? `⚡ ${playerLabel(cpuSeat)}'s nerf eliminates your ${who} — and that ends the game!`
            : `⚡ ${playerLabel(cpuSeat)}'s nerf eliminates your ${who}!`,
        );
        return;
      }
      if (action.kind === "use-pickup") {
        const result =
          action.power === "trap"
            ? applyPickupTrap(game, cpuSeat, action.position)
            : applyTerraform(game, cpuSeat, action.position);
        if (!result.ok) {
          const done = endTurn(game);
          if (done.ok) {
            setGame(done.state);
            setTurnCount((count) => count + 1);
          }
          return;
        }
        setGame(result.state);
        setSelectedPieceId(null);
        if (action.power === "terraform") {
          // Public board state: the tile visibly changes, so say so.
          playSound("terraform");
          setMessage(
            `🌍 ${playerLabel(cpuSeat)} terraformed (${action.position.x}, ${action.position.y}) into plains!`,
          );
        }
        // A trap placement is silent: no message, no sound — like a setup
        // trap, the human learns nothing until something steps on it.
        return;
      }
      const result = movePieceStep(game, action.pieceId, action.to);
      if (!result.ok) {
        const done = endTurn(game);
        if (done.ok) {
          setGame(done.state);
          setTurnCount((count) => count + 1);
        }
        return;
      }
      setGame(result.state);
      // Base sound only: the CPU's trap-sense reveals are private to
      // it, so the shimmer must never play for its steps.
      playSound(soundForStepOutcome(result.outcome));
      playGameEndSound(result.state);
      setSelectedPieceId(null);

      const piece = getPiece(game, action.pieceId)!;
      const who = `${CHARACTERS[piece.character].emoji} ${playerLabel(cpuSeat)} ${CHARACTERS[piece.character].label}`;
      if (result.outcome.eliminated) {
        if (result.outcome.box === "booby-trap") {
          setMessage(
            result.state.phase === "finished"
              ? `${boxMessage(who, "booby-trap")} Eliminated — and that ends the game!`
              : `${boxMessage(who, "booby-trap")} It was eliminated!`,
          );
        } else {
          setMessage(
            result.state.phase === "finished"
              ? `💥 ${who} walked into one of your traps — and that ends the game!`
              : `💥 ${who} walked into one of your traps and was eliminated!`,
          );
        }
      } else if (result.outcome.scored) {
        setMessage(
          (result.state.phase === "finished"
            ? `🎉 ${who} crossed — that's ${PIECES_TO_WIN}! ${playerLabel(cpuSeat)} wins.`
            : `🎉 ${who} crossed! ${playerLabel(cpuSeat)}: ${result.state.scores[cpuSeat]}/${PIECES_TO_WIN}.`) +
            (result.outcome.shieldBlocked
              ? ` 🛡️ Its shield absorbed the goal-row trap — the trap is spent.`
              : ""),
        );
      } else if (result.outcome.shieldBlocked) {
        setMessage(`🛡️ ${who}'s shield absorbed the trap! The trap is spent.`);
      } else if (result.outcome.box) {
        setMessage(boxMessage(who, result.outcome.box));
      } else {
        setMessage(`${playerLabel(cpuSeat)} (CPU) is thinking…`);
      }
    }, CPU_STEP_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [game, cpuMode, cpuSeat, difficulty, playing, cpuTurn, playGameEndSound]);

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col items-center gap-5 bg-neutral-950 px-4 py-10 text-neutral-100">
      <header className="text-center">
        <Link
          href="/"
          className="mb-2 inline-block text-sm text-neutral-500 transition hover:text-neutral-300"
        >
          ← Home
        </Link>
        <h1 className="text-4xl font-bold tracking-tight">T-rain</h1>
        <p className="mt-1 text-sm text-neutral-400">
          {finished
            ? "Game over."
            : playing
              ? `First to ${PIECES_TO_WIN} pieces across wins.`
              : "Setup: place your pieces and hide your traps."}
        </p>
      </header>

      <div className="flex flex-wrap items-center justify-center gap-3">
        <span className="rounded-full bg-neutral-800 px-3 py-1 text-sm">
          Seed{" "}
          <span className="inline-block min-w-[9ch] text-left font-mono font-semibold">
            {game.seed}
          </span>
        </span>
        <span className="rounded-full bg-neutral-800 px-3 py-1 text-sm">
          Biome{" "}
          <span className="inline-block min-w-[14ch] text-left font-semibold">
            {palette.label}
          </span>
        </span>
        <button
          type="button"
          onClick={() => newGame(Math.floor(Math.random() * 1_000_000))}
          className="rounded-full bg-neutral-700 px-4 py-1.5 text-sm font-semibold transition hover:bg-neutral-600"
        >
          🎲 New game
        </button>
        <button
          type="button"
          onClick={() => newGame(dailySeed(new Date()))}
          aria-pressed={onDailyBoard}
          title={onDailyBoard ? "You're on today's board" : "Play today's board"}
          className={`rounded-full px-4 py-1.5 text-sm font-semibold transition ${
            onDailyBoard
              ? "bg-emerald-600 text-white hover:bg-emerald-500"
              : "bg-neutral-700 hover:bg-neutral-600"
          }`}
        >
          📅 Daily board
        </button>
        <form onSubmit={onSeedSubmit} className="flex items-center gap-2">
          <input
            value={seedText}
            onChange={(event) => setSeedText(event.target.value)}
            inputMode="numeric"
            aria-label="Seed"
            className="w-24 rounded-full bg-neutral-800 px-3 py-1.5 font-mono text-sm outline-none focus:ring-2 focus:ring-emerald-500"
          />
          <button
            type="submit"
            className="rounded-full bg-neutral-700 px-3 py-1.5 text-sm font-medium transition hover:bg-neutral-600"
          >
            Go to seed
          </button>
        </form>
        <button
          type="button"
          onClick={toggleMute}
          aria-label={muted ? "Unmute sounds" : "Mute sounds"}
          title={muted ? "Sounds muted" : "Sounds on"}
          className="rounded-full bg-neutral-800 px-3 py-1.5 text-sm font-medium transition hover:bg-neutral-700"
        >
          {muted ? "🔇 Muted" : "🔊 Sound"}
        </button>
        {!playing && !finished && (
          <label className="flex cursor-pointer items-center gap-2 rounded-full bg-neutral-800 px-3 py-1.5 text-sm select-none">
            <input
              type="checkbox"
              checked={cpuMode}
              onChange={(event) => setCpuMode(event.target.checked)}
              className="accent-emerald-500"
            />
            🤖 CPU plays {playerLabel(cpuSeat)}
          </label>
        )}
        {!playing && !finished && cpuMode && (
          <label className="flex items-center gap-2 rounded-full bg-neutral-800 px-3 py-1.5 text-sm">
            Difficulty
            <select
              value={difficulty}
              onChange={(event) =>
                setDifficulty(event.target.value as CpuDifficulty)
              }
              aria-label="CPU difficulty"
              className="rounded-full bg-neutral-700 px-2 py-0.5 text-sm"
            >
              <option value="normal">Normal</option>
              <option value="hard">Hard</option>
            </select>
          </label>
        )}
      </div>

      {!playing && !finished && cpuMode && (
        <p className="text-sm text-neutral-300">
          vs {CPU_DIFFICULTIES[difficulty].label}:{" "}
          {ladderSummary(ladder[difficulty])} ·{" "}
          <button
            type="button"
            onClick={resetLadderTier}
            className="underline decoration-neutral-600 underline-offset-2 transition hover:text-neutral-100"
          >
            Reset
          </button>
        </p>
      )}

      {!playing && (
        <p className="text-sm text-neutral-300">
          📅 Daily board:{" "}
          {todayResult === "win"
            ? "won today"
            : todayResult === "loss"
              ? "lost today"
              : "not played yet today"}
          {streak > 0 && <> · 🔥 {streak}-day streak</>}
        </p>
      )}

      {!playing && !humanApplied && (
        <>
          <p className="text-center text-sm text-neutral-300">
            You are{" "}
            <span
              className="font-semibold"
              style={{ color: PLAYER_COLORS[humanSeat] }}
            >
              {playerLabel(humanSeat)} (
              {humanSeat === "north" ? "blue" : "red"})
            </span>
            . Place {PIECES_PER_PLAYER} pieces in your back 3 rows, then{" "}
            {TRAPS_PER_PLAYER} traps in your zone + the neutral row (max{" "}
            {MAX_NEUTRAL_TRAPS} neutral). Legal tiles are outlined white — click
            a placed piece to pick it back up. 🎁 is a mystery box: yours waits
            in the enemy zone, and a trap can&apos;t sit on one.
          </p>

          <SetupTray
            mode={mode}
            onModeChange={setMode}
            draftPieceCount={draftPieceCount}
            trapCount={draftTraps.length}
            neutralTrapCount={neutralTrapCount}
            draftPieces={draftPieces}
            selectedCharacter={selectedCharacter}
            onSelectCharacter={setSelectedCharacter}
          />
        </>
      )}

      {/*
        The banner slot is always rendered with room for two lines
        (text-sm line-height 20px × 2 + py-2 16px = 56px). It used to
        mount/unmount with the message, which moved the board below it
        by ~56px on every click that set or cleared a message — the
        "scroll shift" on tile clicks. Now only the text and the amber
        background come and go; the board stays put. A 3-line message
        on a narrow phone can still grow the slot by one line.
      */}
      <p
        aria-live="polite"
        className={`min-h-[56px] rounded-lg px-4 py-2 text-center text-sm ${
          message ? "bg-amber-500/15 text-amber-300" : "text-transparent"
        }`}
      >
        {message ?? " "}
      </p>

      <Board
        tiles={game.tiles}
        biome={game.biome}
        pieces={displayPieces}
        traps={displayTraps}
        revealedTrapKeys={displayRevealedTrapKeys}
        nerfMarkers={game.nerfMarkers}
        postGame={finished}
        mysteryBoxes={game.mysteryBoxes}
        highlighted={highlighted}
        dangerHighlighted={dangerHighlighted}
        piecesKey={gameId}
        selectedKey={
          playing && selectedPiece ? tileKey(selectedPiece.position) : undefined
        }
        onTileClick={
          finished || (humanApplied && inSetup) || cpuTurn
            ? undefined
            : handleBoardClick
        }
      />

      {!playing && !humanApplied && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => {
              setDraftPieces({});
              setMessage(null);
            }}
            className="rounded-full bg-neutral-800 px-4 py-1.5 text-sm transition hover:bg-neutral-700"
          >
            Clear pieces
          </button>
          <button
            type="button"
            onClick={() => {
              setDraftTraps([]);
              setMessage(null);
            }}
            className="rounded-full bg-neutral-800 px-4 py-1.5 text-sm transition hover:bg-neutral-700"
          >
            Clear traps
          </button>
          <button
            type="button"
            onClick={fillMine}
            disabled={setupComplete}
            className="rounded-full bg-neutral-800 px-4 py-1.5 text-sm transition hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            🎲 {draftEmpty ? "Auto-place mine" : "Auto-place the rest"}
          </button>
          <button
            type="button"
            onClick={suggestTrapsMine}
            className="rounded-full bg-neutral-800 px-4 py-1.5 text-sm transition hover:bg-neutral-700"
          >
            💣 Suggest traps
          </button>
          {preBulkDraft && (
            <button
              type="button"
              onClick={undoBulk}
              className="rounded-full bg-neutral-800 px-4 py-1.5 text-sm transition hover:bg-neutral-700"
            >
              ↩ Undo
            </button>
          )}
          <button
            type="button"
            onClick={applyMine}
            disabled={!setupComplete}
            className="rounded-full bg-emerald-600 px-4 py-1.5 text-sm font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Lock in my setup
          </button>
        </div>
      )}

      {humanApplied && inSetup && (
        <button
          type="button"
          onClick={startGame}
          className="rounded-full bg-emerald-600 px-5 py-2 text-sm font-semibold text-white transition hover:bg-emerald-500"
        >
          ▶ Start game — {playerLabel(cpuSeat)} sets up in secret
        </button>
      )}

      {(playing || finished) && (
        <section className="flex flex-col items-center gap-3 text-center">
          <p className="text-lg">
            <span style={{ color: PLAYER_COLORS.north }} className="font-bold">
              North {game.scores.north}
            </span>
            <span className="text-neutral-500"> / {PIECES_TO_WIN} · </span>
            <span style={{ color: PLAYER_COLORS.south }} className="font-bold">
              South {game.scores.south}
            </span>
            <span className="text-neutral-500"> / {PIECES_TO_WIN}</span>
          </p>
          {cpuMode && (
            <p className="text-sm text-neutral-400">
              CPU difficulty: {CPU_DIFFICULTIES[difficulty].label}
            </p>
          )}

          {finished ? (
            <>
              <p className="text-2xl font-bold">
                🏆{" "}
                <span
                  style={{
                    color: game.winner
                      ? PLAYER_COLORS[game.winner]
                      : undefined,
                  }}
                >
                  {game.winner ? playerLabel(game.winner) : ""}
                </span>{" "}
                wins the game!
              </p>
              {cpuMode && (
                <p className="max-w-md text-sm text-neutral-300">
                  vs {CPU_DIFFICULTIES[difficulty].label}:{" "}
                  {ladderSummary(ladder[difficulty])}
                </p>
              )}
              <p className="max-w-md text-sm text-neutral-300">
                {game.winner && game.scores[game.winner] >= PIECES_TO_WIN
                  ? `${PIECES_TO_WIN} pieces crossed the board — settled in ${turnCount} turns.`
                  : `Settled by attrition in ${turnCount} turns: the loser dropped below ${PIECES_TO_WIN} pieces still able to score.`}
              </p>
              <p className="max-w-md text-sm text-neutral-400">
                Every hidden trap is now revealed on the board —{" "}
                {playerLabel("north")} had{" "}
                {
                  game.traps.filter(
                    (t) => t.owner === "north" && !t.triggered,
                  ).length
                }{" "}
                that never fired, {playerLabel("south")} had{" "}
                {
                  game.traps.filter(
                    (t) => t.owner === "south" && !t.triggered,
                  ).length
                }
                .
              </p>
              {game.pickups.length > 0 && (
                <p className="max-w-md text-sm text-neutral-400">
                  {unclaimedPickupNote(game.pickups)}
                </p>
              )}
              <div className="flex flex-wrap justify-center gap-3 text-sm">
                {(["north", "south"] as PlayerId[]).map((player) => (
                  <div
                    key={player}
                    className="flex flex-col items-center gap-0.5 rounded-lg bg-neutral-900 px-5 py-3"
                  >
                    <span
                      className="font-semibold"
                      style={{ color: PLAYER_COLORS[player] }}
                    >
                      {playerLabel(player)}
                    </span>
                    <span>🎉 {game.scores[player]} crossed</span>
                    <span>
                      💥{" "}
                      {
                        game.pieces.filter(
                          (p) =>
                            p.owner === player && p.status === "eliminated",
                        ).length
                      }{" "}
                      eliminated
                    </span>
                    <span>
                      🐾{" "}
                      {
                        game.pieces.filter(
                          (p) => p.owner === player && p.status === "active",
                        ).length
                      }{" "}
                      still on the board
                    </span>
                    <span>
                      🪤{" "}
                      {
                        game.traps.filter(
                          (t) => t.owner === player && t.triggered,
                        ).length
                      }{" "}
                      traps fired
                    </span>
                  </div>
                ))}
              </div>
              <p className="max-w-md text-sm text-neutral-400">
                Rematch swaps seats — next game you play{" "}
                {playerLabel(otherPlayer(humanSeat))}.
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    rematch(Math.floor(Math.random() * 1_000_000_000))
                  }
                  className="rounded-full bg-emerald-600 px-5 py-2 text-sm font-semibold text-white transition hover:bg-emerald-500"
                >
                  🔄 Rematch — new board
                </button>
                <button
                  type="button"
                  onClick={() => rematch(game.seed)}
                  className="rounded-full bg-neutral-800 px-5 py-2 text-sm transition hover:bg-neutral-700"
                >
                  ↩ Replay this board
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="text-sm text-neutral-300">
                <span
                  className="font-semibold"
                  style={{ color: PLAYER_COLORS[game.currentPlayer] }}
                >
                  {playerLabel(game.currentPlayer)}
                </span>{" "}
                to move · Movement points:{" "}
                <span className="font-mono font-semibold">
                  {game.movementPointsLeft}/{MOVEMENT_POINTS_PER_TURN}
                </span>
                {" "}· ⚡{" "}
                <span
                  className="font-mono font-semibold"
                  title="Nerf tokens — earn one per crossing (usable next turn); a nerf costs 1 token + 3 pool points"
                >
                  {game.nerfTokens[game.currentPlayer]}/{NERF_TOKEN_CAP}
                </span>
                {selectedPiece && (
                  <>
                    {" "}
                    · {CHARACTERS[selectedPiece.character].emoji}{" "}
                    {CHARACTERS[selectedPiece.character].label} selected, spent{" "}
                    {game.spentThisTurn[selectedPiece.id] ?? 0}/
                    {MAX_POINTS_PER_PIECE_PER_TURN}
                    {(game.bonusPoints[selectedPiece.id] ?? 0) > 0 && (
                      <> + {game.bonusPoints[selectedPiece.id]}🎁 free</>
                    )}
                    {selectedPiece.hasTrapSense && <> · 🔍 trap sense</>}
                    {selectedPiece.hasShield && <> · 🛡️ shield</>}
                  </>
                )}
                {nerfArmed && (
                  <>
                    {" "}·{" "}
                    <span className="font-semibold text-red-400">
                      nerf targeting — tap a red piece
                    </span>
                  </>
                )}
                {!cpuTurn &&
                  game.heldPowers[game.currentPlayer].length > 0 && (
                    <>
                      {" "}·{" "}
                      <span className="font-semibold text-amber-300">
                        {game.heldPowers[game.currentPlayer]
                          .map((kind) =>
                            kind === "trap"
                              ? "💣 extra trap held — use it this turn (3 pts)"
                              : "🌍 terraform held — use it this turn (3 pts)",
                          )
                          .join(" · ")}
                      </span>
                    </>
                  )}
                {powerArmed && (
                  <>
                    {" "}·{" "}
                    <span className="font-semibold text-amber-300">
                      {powerArmed === "trap"
                        ? "extra trap targeting — tap any tile"
                        : "terraform targeting — tap a water or forest tile"}
                    </span>
                  </>
                )}
              </p>
              {cpuTurn ? (
                <p className="animate-pulse text-sm text-neutral-300">
                  🤖 {playerLabel(cpuSeat)} (CPU) is thinking…
                </p>
              ) : (
                <div className="flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={handleEndTurn}
                    className="rounded-full bg-emerald-600 px-5 py-2 text-sm font-semibold text-white transition hover:bg-emerald-500"
                  >
                    End turn ⏭
                  </button>
                  <button
                    type="button"
                    onClick={toggleNerf}
                    disabled={
                      game.nerfTokens[game.currentPlayer] < 1 ||
                      game.movementPointsLeft < NERF_POOL_COST
                    }
                    className={`rounded-full px-5 py-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                      nerfArmed
                        ? "bg-red-600 text-white hover:bg-red-500"
                        : "bg-neutral-800 hover:bg-neutral-700"
                    }`}
                  >
                    {nerfArmed ? "⚡ Cancel nerf" : "⚡ Nerf"}
                  </button>
                  {game.heldPowers[game.currentPlayer].includes("trap") && (
                    <button
                      type="button"
                      onClick={() => togglePower("trap")}
                      disabled={
                        game.movementPointsLeft < PICKUP_POWER_COST
                      }
                      className={`rounded-full px-5 py-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                        powerArmed === "trap"
                          ? "bg-amber-600 text-white hover:bg-amber-500"
                          : "bg-neutral-800 hover:bg-neutral-700"
                      }`}
                    >
                      {powerArmed === "trap"
                        ? "💣 Cancel trap"
                        : "💣 Place extra trap"}
                    </button>
                  )}
                  {game.heldPowers[game.currentPlayer].includes("terraform") && (
                    <button
                      type="button"
                      onClick={() => togglePower("terraform")}
                      disabled={
                        game.movementPointsLeft < PICKUP_POWER_COST
                      }
                      className={`rounded-full px-5 py-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                        powerArmed === "terraform"
                          ? "bg-amber-600 text-white hover:bg-amber-500"
                          : "bg-neutral-800 hover:bg-neutral-700"
                      }`}
                    >
                      {powerArmed === "terraform"
                        ? "🌍 Cancel terraform"
                        : "🌍 Terraform"}
                    </button>
                  )}
                </div>
              )}
              <p className="max-w-md text-xs text-neutral-500">
                {cpuMode
                  ? `You play ${playerLabel(humanSeat)} against the CPU. Its untriggered traps stay hidden from you, and it can't see yours — it plays from the same limited view you have.`
                  : "Hotseat: both sides play on this screen, and trap visibility follows whose turn it is — the player to move sees only their own untriggered traps."}
              </p>
            </>
          )}
          <p className="text-xs text-neutral-500">
            Board seed {game.seed} · {palette.label} biome
          </p>
        </section>
      )}
    </main>
  );
}
