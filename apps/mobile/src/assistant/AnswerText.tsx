import { Fragment } from "react";
import { StyleSheet, Text, View } from "react-native";
import { fontFamily, leading, space, useTheme } from "../theme";
import type { Message } from "./api";

export function AnswerText({ content, numbers }: Pick<Message, "content" | "numbers">) {
  const theme = useTheme();
  // Python zählt Unicode-Codepunkte, React Native schneidet JS-Strings in
  // UTF-16. Die Originalpositionen bleiben auch bei Emoji vor einer Zahl stabil.
  const offsets = [0];
  let codeUnits = 0;
  for (const character of content) {
    codeUnits += character.length;
    offsets.push(codeUnits);
  }
  const ranges = (numbers?.items ?? [])
    .flatMap((item) => {
      const start = offsets[item.start];
      const end = offsets[item.end];
      return item.status === "unbelegt" && start !== undefined && end !== undefined && start < end
        ? [{ start, end }]
        : [];
    })
    .sort((a, b) => a.start - b.start);

  function checkedText(start: number, end: number) {
    const segments = [];
    let cursor = start;
    for (const range of ranges) {
      if (range.end <= cursor) continue;
      if (range.start >= end) break;
      const markedStart = Math.max(cursor, range.start);
      const markedEnd = Math.min(end, range.end);
      segments.push(content.slice(cursor, markedStart));
      segments.push(
        <Text
          key={markedStart}
          style={{
            color: theme.highlight,
            backgroundColor: theme.highlightMuted,
            fontWeight: "700",
          }}
        >
          {content.slice(markedStart, markedEnd)}
        </Text>,
      );
      cursor = markedEnd;
    }
    segments.push(content.slice(cursor, end));
    return segments;
  }

  let position = 0;
  let code = false;
  return (
    <View style={styles.answer}>
      {content.split("\n").map((line) => {
        const start = position;
        position += line.length + 1;
        if (/^\s*```/.test(line)) {
          code = !code;
          return null;
        }
        if (!line.trim()) return <View key={start} style={styles.paragraphGap} />;
        const heading = !code ? /^\s{0,3}#{1,6}\s+/.exec(line) : null;
        const bullet = !code ? /^\s*[-*+]\s+/.exec(line) : null;
        const prefix = heading?.[0].length ?? bullet?.[0].length ?? 0;
        const body = line.slice(prefix);
        const bodyStart = start + prefix;
        const runs = [];
        let cursor = 0;
        if (!code) {
          for (const match of body.matchAll(/\*\*([^*]+)\*\*|`([^`]+)`/g)) {
            const index = match.index ?? 0;
            runs.push(...checkedText(bodyStart + cursor, bodyStart + index));
            const delimiter = match[1] ? 2 : 1;
            runs.push(
              <Text key={bodyStart + index} style={match[1] ? styles.bold : styles.mono}>
                {checkedText(
                  bodyStart + index + delimiter,
                  bodyStart + index + match[0].length - delimiter,
                )}
              </Text>,
            );
            cursor = index + match[0].length;
          }
        }
        runs.push(...checkedText(bodyStart + cursor, start + line.length));
        return (
          <Text
            key={start}
            selectable
            accessibilityRole={heading ? "header" : undefined}
            style={[
              styles.text,
              { color: theme.textPrimary },
              heading && styles.heading,
              code && styles.mono,
            ]}
          >
            {bullet ? "•  " : ""}
            {runs.map((run, index) => (
              <Fragment key={index}>{run}</Fragment>
            ))}
          </Text>
        );
      })}
      {numbers?.unverified ? (
        <Text style={[styles.check, { color: theme.highlight }]}>
          {numbers.unverified === 1
            ? "1 Zahl ist nicht belegt."
            : `${numbers.unverified} Zahlen sind nicht belegt.`}
        </Text>
      ) : numbers?.items.length ? (
        <Text style={[styles.check, { color: theme.positive }]}>
          Zahlen anhand der Quellen geprüft
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  answer: { gap: space.xs },
  paragraphGap: { height: space.xs },
  text: { fontSize: 15, lineHeight: leading(15) },
  heading: { fontSize: 17, lineHeight: leading(17), fontWeight: "700", marginTop: space.xs },
  bold: { fontWeight: "700" },
  mono: { fontFamily: fontFamily.mono },
  check: { fontSize: 12, lineHeight: leading(12), marginTop: space.xs, fontWeight: "600" },
});
