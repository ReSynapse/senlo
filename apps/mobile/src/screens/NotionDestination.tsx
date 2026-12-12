import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import {
  notionFieldRoles,
  type NotionDestinationModel,
} from "../../../../src/core/models/notion-destination.ts";
import { Button, Field, ErrorMessage } from "../components";
import { useTheme } from "../styles";

export function NotionDestination({ model }: { model: NotionDestinationModel }) {
  useSignals();
  const { ui } = useTheme(),
    openRole = useSignal<(typeof notionFieldRoles)[number]["key"] | null>(null);
  return (
    <View style={{ gap: 12 }}>
      <ErrorMessage message={model.error.value} />
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          {model.notice.value}
        </Text>
      ) : null}
      {model.stale.value ? (
        <Button
          label="Refresh destination status"
          kind="quiet"
          disabled={model.busy.value}
          onPress={() => void model.refresh()}
        />
      ) : null}
      {model.canConfigure.value ? (
        <>
          <Field
            label="Search shared Notion databases"
            value={model.query.value}
            onChangeText={(value) => {
              model.query.value = value;
            }}
            editable={!model.busy.value}
          />
          <Text style={ui.muted}>Only databases shared with this connection can be selected.</Text>
          <Button
            label="Find databases"
            kind="quiet"
            disabled={!model.canManage.value}
            onPress={() => void model.search()}
          />
          {model.sources.value.map((source) => (
            <Button
              key={source.id}
              label={`Use ${source.name}`}
              kind="quiet"
              disabled={!model.canManage.value}
              onPress={() => void model.inspect(source.id)}
            />
          ))}
          {model.nextCursor.value ? (
            <Button
              label="Load more databases"
              kind="quiet"
              disabled={!model.canLoadMore.value}
              onPress={() => void model.search(true)}
            />
          ) : null}
          {model.complete.value && model.sources.value.length === 0 ? (
            <Text style={ui.muted}>
              No matching databases found. Share a database with this connection, then search again.
            </Text>
          ) : null}
          <Field
            label="Notion data source ID (optional alternative)"
            value={model.dataSourceId.value}
            onChangeText={(value) => {
              model.dataSourceId.value = value;
            }}
            editable={!model.busy.value}
            autoCapitalize="none"
          />
          <Button
            label="Inspect database"
            kind="quiet"
            disabled={!model.canManage.value}
            onPress={() => void model.inspect()}
          />
          {model.inspected.value && !model.review.value ? (
            <>
              <Text accessibilityRole="header" style={ui.heading}>
                Map fields in {model.inspected.value.name}
              </Text>
              <Text style={ui.muted}>
                Choose a URL property for the email link and a dedicated text property for the
                recovery reference. The reference helps find a task after a lost response.
              </Text>
              {notionFieldRoles.map((role) => {
                const source = model.inspected.value!,
                  selected = model.form.fields[role.key].value;
                return (
                  <View key={role.key} style={{ gap: 8 }}>
                    <Text style={ui.label}>
                      {role.label}
                      {role.required ? " (required)" : ""}
                    </Text>
                    <Text style={ui.body}>
                      {source.properties.find((property) => property.id === selected)?.name ??
                        (role.required ? "Choose a property" : "Not included")}
                    </Text>
                    <Button
                      label={`Change ${role.label.toLowerCase()}`}
                      kind="quiet"
                      disabled={!model.canManage.value}
                      onPress={() => {
                        openRole.value = openRole.peek() === role.key ? null : role.key;
                      }}
                    />
                    {openRole.value === role.key ? (
                      <>
                        {!role.required ? (
                          <Button
                            label="Not included"
                            kind="quiet"
                            selected={!selected}
                            disabled={!model.canManage.value}
                            onPress={() => {
                              model.form.fields[role.key].value = null;
                              openRole.value = null;
                            }}
                          />
                        ) : null}
                        {source.properties
                          .filter((property) => property.type === role.type)
                          .map((property) => (
                            <Button
                              key={property.id}
                              label={property.name}
                              kind="quiet"
                              selected={selected === property.id}
                              disabled={!model.canManage.value}
                              onPress={() => {
                                model.form.fields[role.key].value = property.id;
                                openRole.value = null;
                              }}
                            />
                          ))}
                      </>
                    ) : null}
                    <ErrorMessage message={model.form.errors.value[role.key]} />
                  </View>
                );
              })}
              <Button
                label="Review destination"
                disabled={!model.canManage.value}
                onPress={() => void model.form.submit()}
              />
            </>
          ) : null}
          {model.review.value ? (
            <View style={ui.card}>
              <Text accessibilityRole="header" style={ui.heading}>
                Review {model.review.value.source.name}
              </Text>
              {notionFieldRoles.map((role) => (
                <Text key={role.key} style={ui.body}>
                  {role.label}:{" "}
                  {model.review.value!.source.properties.find(
                    (property) => property.id === model.review.value!.body.fields[role.key],
                  )?.name ?? "Not included"}
                </Text>
              ))}
              <Text style={ui.muted}>
                Saving enables explicit task creation. Existing mail is never copied automatically.
              </Text>
              <Button
                label="Save task destination"
                disabled={!model.canSave.value}
                onPress={() => void model.save()}
              />
              <Button
                label="Change fields"
                kind="quiet"
                disabled={model.busy.value}
                onPress={model.editReview}
              />
            </View>
          ) : null}
        </>
      ) : null}
      {model.canPause.value ? (
        <Button label="Pause task creation" kind="quiet" onPress={() => void model.pause()} />
      ) : null}
    </View>
  );
}
