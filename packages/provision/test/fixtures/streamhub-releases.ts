import type { Template } from "../../src/metadata.js";

type Migration = {
  tag: string;
  new_classes?: string[];
  new_sqlite_classes?: string[];
};

export function migrationsThrough(template: Template, tag: string) {
  const migrations = template.migrations as Migration[];
  const index = migrations.findIndex((migration) => migration.tag === tag);
  if (index < 0) throw new Error(`Missing template migration ${tag}`);
  return migrations.slice(0, index + 1);
}

export function introducedClasses(migrations: Migration[]) {
  return new Set(
    migrations.flatMap((m) => [
      ...(m.new_classes ?? []),
      ...(m.new_sqlite_classes ?? []),
    ]),
  );
}

export function streamHubReleases(template: Template) {
  const migrations = migrationsThrough(template, "v6");
  const earlier = migrations.slice(0, -1);
  const classes = introducedClasses(earlier);
  const bindings = template.durable_objects.bindings.filter(
    (binding: { class_name: string }) => classes.has(binding.class_name),
  );
  const bridge = { ...template, migrations, durable_objects: { bindings } };
  const bound = {
    ...bridge,
    durable_objects: {
      bindings: [...bindings, { name: "STREAM_HUB", class_name: "StreamHub" }],
    },
  };
  return { v5: { ...bridge, migrations: earlier }, bridge, bound };
}
