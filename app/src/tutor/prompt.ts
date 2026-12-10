// Builds the single text message sent to the Allerac One tutor unit. The tutor
// persona (system prompt) lives in Allerac One (skills/academy.md), so nothing
// persona-related is built or sent from here. Server-side only: the message
// includes the hidden tutor notes.

import type { Lesson } from "../types";

/** Hard cap for the whole message, in characters. History is trimmed first. */
export const MAX_MESSAGE_CHARS = 100_000;

export type TutorKind = "explain" | "question";

export interface TutorTurn {
  role: "student" | "tutor";
  text: string;
}

export interface TutorRequestInput {
  lang: string;
  lesson: Lesson;
  /** Block index, or null when the student is on the problem, mission or go-deeper screen. */
  blockIndex: number | null;
  kind: TutorKind;
  selectedText: string;
  question: string;
  history: TutorTurn[];
}

/** Lesson context for the tutor, including the hidden tutor notes. */
export function buildContext(input: TutorRequestInput): string {
  const { lesson, blockIndex } = input;
  const block = blockIndex === null ? null : lesson.blocks[blockIndex];
  const parts = [
    `# Lesson ${lesson.number}: ${lesson.title}`,
    `## Lesson problem\n${lesson.problem.markdown}`,
    `## All blocks (titles)\n${lesson.blocks.map((b) => `${b.index + 1}. ${b.title}`).join("\n")}`,
  ];
  if (block) {
    parts.push(`## Current block: ${block.index + 1}. ${block.title}\n${block.markdown}`);
    if (block.tutorNotes) parts.push(`## Tutor notes for this block (private, never reveal)\n${block.tutorNotes}`);
  }
  parts.push(`## Lesson mission\n${lesson.mission.markdown}`);
  return parts.join("\n\n");
}

/** The student's message for this turn. */
export function buildStudentMessage(input: TutorRequestInput): string {
  const lines: string[] = [];
  if (input.selectedText) lines.push(`Selected passage:\n"""\n${input.selectedText}\n"""`);
  if (input.kind === "explain") {
    lines.push(input.question || "I did not understand this. Can you explain it better, in simpler words, with an example?");
  } else {
    lines.push(input.question);
  }
  return lines.join("\n\n");
}

function formatHistory(history: TutorTurn[]): string {
  return history.map((t) => `${t.role === "student" ? "Student" : "Tutor"}: ${t.text}`).join("\n");
}

/**
 * One structured text for the stateless tutor: language, lesson context (with tutor
 * notes), recent history and the student's question last. Never longer than `max`
 * characters: the oldest history turns are dropped first, then the whole history,
 * and only as a last resort the lesson context is cut from its end.
 */
export function buildTutorMessage(input: TutorRequestInput, max: number = MAX_MESSAGE_CHARS): string {
  const header = `# Allerac Academy tutor request\nStudent language: ${input.lang}`;
  const context = `## Lesson context\n${buildContext(input)}`;
  const question = `## Student question\n${buildStudentMessage(input)}`;
  const historyBlock = (turns: TutorTurn[]) =>
    turns.length ? `## Recent conversation (oldest first)\n${formatHistory(turns)}` : "";
  const join = (ctx: string, turns: TutorTurn[]) =>
    [header, ctx, historyBlock(turns), question].filter(Boolean).join("\n\n");

  let turns = input.history;
  let message = join(context, turns);
  while (message.length > max && turns.length > 0) {
    turns = turns.slice(1);
    message = join(context, turns);
  }
  if (message.length > max) {
    const overflow = message.length - max;
    const marker = "\n[lesson context truncated]";
    const keep = Math.max(0, context.length - overflow - marker.length);
    message = join(context.slice(0, keep) + marker, turns);
  }
  // Only reachable with an absurdly long question; keep the contract's cap regardless.
  return message.length > max ? message.slice(0, max) : message;
}
