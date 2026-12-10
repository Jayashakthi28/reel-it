import React from "react";
import { Composition, Folder, Still } from "remotion";
import { calculateCoverMetadata, Cover } from "./Cover";
import { CharacterSheet, FaceSheet, LibrarySheet } from "./dev/CharacterSheet";
import type { CoverProps } from "./lib/cover";
import { loadThemeFonts } from "./lib/fonts";
import { calculateReelMetadata } from "./lib/resolve";
import type { ReelProps } from "./lib/schema";
import { CHARACTER_IDS, FPS, HEIGHT, WIDTH } from "./lib/theme";
import { Reel } from "./Reel";

loadThemeFonts();

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="Reel"
        component={Reel}
        durationInFrames={300}
        fps={FPS}
        width={WIDTH}
        height={HEIGHT}
        defaultProps={{ reelId: "example" } satisfies ReelProps}
        calculateMetadata={calculateReelMetadata}
      />
      <Still
        id="Cover"
        component={Cover}
        width={WIDTH}
        height={HEIGHT}
        defaultProps={{ reelId: "example" } satisfies CoverProps}
        calculateMetadata={calculateCoverMetadata}
      />
      <Folder name="QA">
        {CHARACTER_IDS.map((cid) => (
          <Still
            key={cid}
            id={`Sheet-${cid}`}
            component={CharacterSheet}
            width={2120}
            height={1900}
            defaultProps={{ who: cid, speaking: false }}
          />
        ))}
        <Still id="Faces" component={FaceSheet} width={1400} height={900} />
        <Still id="Props" component={LibrarySheet} width={2000} height={Math.max(1000, 1000)} />
      </Folder>
    </>
  );
};
