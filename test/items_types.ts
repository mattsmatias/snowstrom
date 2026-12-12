// compile-time check: a plain number can never be passed as the actor
import type { ItemStore } from '../src/db/items.js';
declare const it: ItemStore;
// @ts-expect-error a number (e.g. actorId from a packet) is not an Actor
void it.issue(9, 'syy', 'x', 1, 'r');
// @ts-expect-error an object that only looks like an actor is not one
void it.gift({ id: 9, name: 'Maestro' }, 1, 2, 'r');
