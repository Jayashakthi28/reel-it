/**
 * Active theme component registry.
 * Maps role ids, background ids, and prop ids from theme/theme.json & theme/inventory.json
 * to their React/SVG components. Swap this file + theme/*.json to skin the renderer for any pack.
 */
import React from "react";
import type { CharacterRigProps } from "../characters/rig";
import { KitchenBg, type BgProps } from "./backgrounds/KitchenBg";
import { Mira } from "./characters/Mira";
import { NanaRose } from "./characters/NanaRose";
import { PropView } from "./props/KitchenProps";

export const CHARACTER_COMPONENTS: Record<string, React.ComponentType<CharacterRigProps>> = {
  mira: Mira,
  "nana-rose": NanaRose,
};

export const BACKGROUND_COMPONENTS: Record<string, React.ComponentType<BgProps>> = {
  kitchen: KitchenBg,
};

export { PropView };
