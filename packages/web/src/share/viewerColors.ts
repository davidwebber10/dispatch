import { createContext } from 'react';

/** The pointer colour of a person in the share room, by the name on their messages (PrettyView provides it). */
export const ViewerColors = createContext<(name: string) => string | undefined>(() => undefined);
