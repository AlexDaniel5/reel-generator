import type { GameProfile } from "../types";

export const GTA6: GameProfile = {
  game: "Grand Theft Auto VI",
  categories: {
    chaos: "a situation that escalates or goes wrong in a way nobody planned",
    funny_npc: "an NPC says or does something ridiculous, or reacts absurdly",
    fail: "the player's plan collapses, especially right after confidence, or with comic timing",
    skill: "an impressive stunt, shot, escape or near miss",
    detail: "a surprising detail, secret, easter egg or odd physics",
    story: "a dramatic or memorable character or dialogue moment",
    reaction: "the player's own reaction or commentary is what makes it",
  },
  routine:
    "driving or riding along a road, ordinary traffic, walking, menus, maps, loading screens, a plain " +
    "shootout, a plain crash or fall, a car exploding, a police chase that goes nowhere, explaining plans to camera",
  lookFor:
    "something specific goes wrong, gets ridiculous, or pays off: irony (confidence, then instant disaster), " +
    "NPCs or animals behaving absurdly, escalation, a narrow escape, a stunt that lands, a joke that lands, " +
    "a surprising detail, a reaction worth seeing",
  weights: {
    entertainment: 0.25,
    unexpectedness: 0.15,
    payoff: 0.15,
    hook: 0.13,
    context: 0.1,
    visualInterest: 0.1,
    shareability: 0.07,
    replay: 0.05,
  },
};
