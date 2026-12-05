"use client";

import { useState } from "react";
import type {
  FieldCatalogDto,
  ItemTransitionDto,
  WorkItemDto,
} from "@nodera/contracts";
import { ItemFieldsClient } from "./fields-client";
import { ItemTransitionsClient } from "./transitions-client";

export function ItemDetailsClient({
  projectId,
  initialItem,
  initialTransitions,
  catalog,
  canWrite,
  csrf,
  apiOrigin,
}: {
  projectId: string;
  initialItem: WorkItemDto;
  initialTransitions: ItemTransitionDto[];
  catalog: FieldCatalogDto;
  canWrite: boolean;
  csrf: string;
  apiOrigin: string;
}) {
  const [item, setItem] = useState(initialItem);
  const [transitions, setTransitions] = useState(initialTransitions);
  return (
    <>
      <ItemFieldsClient
        projectId={projectId}
        item={item}
        catalog={catalog}
        canWrite={canWrite}
        csrf={csrf}
        apiOrigin={apiOrigin}
        onSaved={(nextItem, nextTransitions) => {
          setItem(nextItem);
          setTransitions(nextTransitions);
        }}
      />
      <ItemTransitionsClient
        projectId={projectId}
        item={item}
        transitions={transitions}
        onItemChange={setItem}
        onTransitionsChange={setTransitions}
        csrf={csrf}
        apiOrigin={apiOrigin}
      />
    </>
  );
}
