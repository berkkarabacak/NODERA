"use client";

import { useState } from "react";
import type {
  FieldCatalogDto,
  ItemCollaborationDto,
  ItemTransitionDto,
  WorkItemDto,
} from "@nodera/contracts";
import { ItemCollaborationClient } from "./collaboration-client";
import { ItemDescriptionClient } from "./description-client";
import { ItemFieldsClient } from "./fields-client";
import { ItemTransitionsClient } from "./transitions-client";

export function ItemDetailsClient({
  projectId,
  initialItem,
  initialTransitions,
  initialCollaboration,
  catalog,
  actorId,
  canWrite,
  canAdminister,
  csrf,
  apiOrigin,
}: {
  projectId: string;
  initialItem: WorkItemDto;
  initialTransitions: ItemTransitionDto[];
  initialCollaboration: ItemCollaborationDto;
  catalog: FieldCatalogDto;
  actorId: string;
  canWrite: boolean;
  canAdminister: boolean;
  csrf: string;
  apiOrigin: string;
}) {
  const [item, setItem] = useState(initialItem);
  const [transitions, setTransitions] = useState(initialTransitions);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const itemChanged = (nextItem: WorkItemDto) => {
    setItem(nextItem);
    setRefreshSignal((current) => current + 1);
  };
  return (
    <>
      <ItemDescriptionClient
        projectId={projectId}
        item={item}
        canWrite={canWrite}
        csrf={csrf}
        apiOrigin={apiOrigin}
        onSaved={itemChanged}
      />
      <ItemFieldsClient
        projectId={projectId}
        item={item}
        catalog={catalog}
        canWrite={canWrite}
        csrf={csrf}
        apiOrigin={apiOrigin}
        onSaved={(nextItem, nextTransitions) => {
          setTransitions(nextTransitions);
          itemChanged(nextItem);
        }}
      />
      <ItemTransitionsClient
        projectId={projectId}
        item={item}
        transitions={transitions}
        onItemChange={itemChanged}
        onTransitionsChange={setTransitions}
        csrf={csrf}
        apiOrigin={apiOrigin}
      />
      <ItemCollaborationClient
        projectId={projectId}
        itemId={item.id}
        initialComments={initialCollaboration.comments}
        initialActivity={initialCollaboration.activity}
        members={initialCollaboration.members}
        actorId={actorId}
        canWrite={canWrite}
        canAdminister={canAdminister}
        refreshSignal={refreshSignal}
        csrf={csrf}
        apiOrigin={apiOrigin}
      />
    </>
  );
}
