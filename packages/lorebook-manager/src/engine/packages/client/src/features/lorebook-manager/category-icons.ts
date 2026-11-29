import {
  BookOpen,
  Clock,
  Compass,
  Crown,
  Dna,
  Feather,
  Flame,
  Folder,
  Ghost,
  Heart,
  Key,
  Landmark,
  Layers,
  MapPin,
  Package,
  ScrollText,
  Shield,
  Sparkles,
  Star,
  Swords,
  Tag,
  User,
  Users,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  ENTITY_FAMILIES,
  type EntityFamily,
  type LmPlacementGroupConfig,
} from "../../../../shared/src/features/agents/lorebook-manager/schema.js";

export const CATEGORY_ICON_COMPONENTS: Record<string, LucideIcon> = {
  user: User,
  users: Users,
  "map-pin": MapPin,
  shield: Shield,
  package: Package,
  ghost: Ghost,
  dna: Dna,
  zap: Zap,
  compass: Compass,
  "book-open": BookOpen,
  heart: Heart,
  crown: Crown,
  flame: Flame,
  star: Star,
  key: Key,
  "scroll-text": ScrollText,
  sparkles: Sparkles,
  clock: Clock,
  landmark: Landmark,
  swords: Swords,
  feather: Feather,
  tag: Tag,
  folder: Folder,
  layers: Layers,
};

export const DEFAULT_FAMILY_ICON_KEY: Record<EntityFamily, string> = {
  character: "user",
  location: "map-pin",
  faction: "shield",
  item: "package",
  creature: "ghost",
  species: "dna",
  ability: "zap",
  quest: "compass",
  lore: "book-open",
};

export const DEFAULT_FAMILY_COLOR_HEX: Record<EntityFamily, string> = {
  character: "#3b82f6",
  location: "#16a56e",
  faction: "#ef4444",
  item: "#d97706",
  creature: "#ea580c",
  species: "#65a30d",
  ability: "#6366f1",
  quest: "#8b5cf6",
  lore: "#64748b",
};

export const DEFAULT_FAMILY_PLURAL_LABELS: Record<EntityFamily, string> = {
  character: "Characters",
  location: "Locations",
  faction: "Factions",
  item: "Items",
  creature: "Creatures",
  species: "Species",
  ability: "Abilities",
  quest: "Quests",
  lore: "Lore",
};

export const CATEGORY_COLOR_SWATCHES = [
  "#3b82f6",
  "#16a56e",
  "#ef4444",
  "#d97706",
  "#ea580c",
  "#65a30d",
  "#6366f1",
  "#8b5cf6",
  "#f43f5e",
  "#64748b",
] as const;

export function categoryIconComponent(iconKey?: string, fallbackFamily: EntityFamily = "lore"): LucideIcon {
  const key = iconKey?.trim();
  if (key && CATEGORY_ICON_COMPONENTS[key]) return CATEGORY_ICON_COMPONENTS[key]!;
  return CATEGORY_ICON_COMPONENTS[DEFAULT_FAMILY_ICON_KEY[fallbackFamily]] ?? ScrollText;
}

export function categoryColorHex(group?: LmPlacementGroupConfig, fallbackFamily: EntityFamily = "lore"): string {
  if (group?.color && /^#[0-9a-f]{6}$/iu.test(group.color)) return group.color;
  if (group && ENTITY_FAMILIES.includes(group.id as EntityFamily)) {
    return DEFAULT_FAMILY_COLOR_HEX[group.id as EntityFamily];
  }
  return DEFAULT_FAMILY_COLOR_HEX[fallbackFamily];
}

export function categoryDisplayLabel(group: LmPlacementGroupConfig | undefined, fallbackFamily: EntityFamily): string {
  const defaultSingular = fallbackFamily[0]!.toUpperCase() + fallbackFamily.slice(1);
  if (!group) return DEFAULT_FAMILY_PLURAL_LABELS[fallbackFamily];
  const label = group.label.trim();
  if (!label || label === defaultSingular) return DEFAULT_FAMILY_PLURAL_LABELS[fallbackFamily];
  return label;
}
