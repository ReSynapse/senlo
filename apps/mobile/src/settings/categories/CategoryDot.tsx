import { View } from "react-native";
import type { Category } from "../../../../../src/core/contracts/mail.ts";
import { useTheme } from "../../styles";

/** A category's colour; a suggested category shows it hollow (web's `.category-dot`). */
export function CategoryDot({
  color,
  suggested,
  size = 10,
}: {
  color: Category["color"];
  suggested?: boolean;
  size?: number;
}) {
  const { categoryColors } = useTheme();
  return (
    <View
      importantForAccessibility="no"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: suggested ? "transparent" : categoryColors[color],
        borderWidth: suggested ? 1.5 : 0,
        borderStyle: suggested ? "dashed" : "solid",
        borderColor: categoryColors[color],
      }}
    />
  );
}
