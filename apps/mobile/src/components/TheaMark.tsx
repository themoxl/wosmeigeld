import Svg, { Circle, Ellipse, Path } from "react-native-svg";
import { useTheme } from "../theme";

type Props = {
  size?: number;
  mood?: "ready" | "thinking" | "sleeping" | "off";
};

// Native version of the pebble and sprout from the web app.
export function TheaMark({ size = 32, mood = "ready" }: Props) {
  const theme = useTheme();
  const muted = mood === "off";
  const ink = muted ? theme.textMuted : theme.purple;
  const outline = muted ? theme.textMuted : theme.purpleStrong;
  const sleeping = mood === "sleeping";
  const thinking = mood === "thinking";

  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      accessible={false}
      importantForAccessibility="no"
    >
      <Path d="M24 9c0-2.1.7-3.6 2-4.6" fill="none" stroke={outline} strokeWidth={2.4} />
      <Path d="M25.8 4.6c1.7-2 4.6-2.4 6.5-1.3-.8 2.1-3.3 3.5-5.9 3.1z" fill={outline} />
      <Path
        d="M24 8.5c8.6 0 14 7.6 14 17.2 0 9.2-5.9 15.3-14 15.3s-14-6.1-14-15.3C10 16.1 15.4 8.5 24 8.5z"
        fill={muted ? "none" : theme.purpleMuted}
        stroke={outline}
        strokeWidth={2.4}
      />
      {sleeping || muted ? (
        <Path
          d={sleeping ? "M17.4 23.4q2.1 1.6 4.2 0m5 0q2.1 1.6 4.2 0" : "M17.8 23.5h3.4m5.6 0h3.4"}
          fill="none"
          stroke={ink}
          strokeWidth={1.8}
          strokeLinecap="round"
        />
      ) : (
        <>
          <Ellipse cx={19.5} cy={thinking ? 21.5 : 23} rx={1.9} ry={2.4} fill={ink} />
          <Ellipse cx={28.5} cy={thinking ? 21.5 : 23} rx={1.9} ry={2.4} fill={ink} />
        </>
      )}
      {sleeping ? <Circle cx={24} cy={29.2} r={1.1} fill={ink} /> : null}
      {!sleeping && !muted ? (
        <Path
          d={thinking ? "M22.6 29.2h2.8" : "M21.4 28.4q2.6 2.3 5.2 0"}
          fill="none"
          stroke={ink}
          strokeWidth={1.8}
          strokeLinecap="round"
        />
      ) : null}
    </Svg>
  );
}
