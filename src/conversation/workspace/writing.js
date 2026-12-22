import { compileContext } from '../../../public/shared/conversation/assembly/index.js';
import { ProtocolError } from '../../../public/shared/conversation/schemas/index.js';
import { selectWorldInfo } from '../../../public/shared/conversation/world-info/index.js';
import { withWritingTextTemplate } from '../composition/helpers.js';
import { validateResource } from '../resources/index.js';
import { auxiliaryConnectionIds } from '../store/references.js';
import { unsupported } from './projection.js';

function existingConnection(store, id) {
    const pending = new Set([id]);
    let selected;
    try {
        // Match the store's transitive connection references, including missing auxiliaries.
        for (const rid of pending) {
            const resource = store.getConnection(rid);
            if (resource?.kind !== 'connection' || resource.id !== rid) unsupported('connectionId');
            if (rid === id) selected = resource;
            for (const other of auxiliaryConnectionIds(resource.data.auxiliary)) pending.add(other);
        }
    } catch (error) {
        if (error instanceof ProtocolError && ['not-found', 'invalid-resource'].includes(error.code)) unsupported('connectionId');
        throw error;
    }
    return selected;
}

/** Build with temporary IDs first. Only a successful create repeats the binding in a store transaction. */
export function prepareWriting(services, projection) {
    const { title, writing, characters, worldbooks, connectionId, workspaceConnection, notices } = projection;
    const existing = connectionId ? existingConnection(services.store, connectionId) : undefined;
    const connection = existing ?? workspaceConnection;
    const build = add => {
        const settings = { writing, tools: [], worldbookIds: [] };
        if (existing) settings.connectionId = existing.id;
        if (workspaceConnection) settings.connectionId = add(workspaceConnection).id;
        const members = characters.map(character => add(character).id);
        if (members.length) settings.characterId = members[0];
        if (members.length > 1) settings.groupId = add({ kind: 'group', name: title, data: { members } }).id;
        settings.worldbookIds = worldbooks.map(book => add(book).id);
        return { title, settings };
    };

    const resources = existing ? [existing] : [];
    const { settings } = build(resource => {
        const temporary = { ...resource, id: `workspace-${resources.length}`, revision: 1 };
        resources.push(temporary);
        return temporary;
    });
    for (const resource of resources) {
        try { validateResource(resource); } catch (error) {
            if (error instanceof ProtocolError) unsupported(resource.kind === 'connection' ? 'connection.capabilities' : resource.kind);
            throw error;
        }
    }
    // Validate even model-free books. Their entries are optional at generation time,
    // so avoid fitting them into a token budget again for every member of the group.
    if (worldbooks.length) {
        try { selectWorldInfo(resources.filter(resource => resource.kind === 'worldbook')); } catch (error) {
            if (error instanceof ProtocolError || error instanceof SyntaxError) unsupported('worldbook.entry');
            throw error;
        }
    }
    if (connection) checkConnection(services, connection, settings, resources);
    const preview = {
        characters: characters.map(({ name }) => ({ name })),
        worldbooks: worldbooks.map(({ name, data }) => ({ name, entryCount: data.entries.length })),
        notices,
    };
    return { preview, build };
}

function checkConnection(services, connection, settings, resources) {
    if (!['chat', 'text'].includes(connection.data.type ?? 'chat')) unsupported('connection.capabilities');
    let capabilities;
    try { capabilities = services.capabilities(connection.data); } catch (error) {
        if (error instanceof ProtocolError || error instanceof TypeError) unsupported('connection.capabilities');
        throw error;
    }
    if (capabilities.supported !== true) unsupported('connection.capabilities');
    // Each member can become the active character. Check its required context, without starting a turn.
    const group = resources.find(resource => resource.kind === 'group');
    for (const characterId of group?.data.members ?? [settings.characterId]) {
        const current = { ...settings, characterId, worldbookIds: [] };
        const snapshot = { conversation: { id: 'writing-preview', settings: current }, settings: current, resources, messages: [] };
        try {
            compileContext(withWritingTextTemplate(snapshot, connection.data.type), { capabilities });
        } catch (error) {
            if (!(error instanceof ProtocolError)) throw error;
            if (error.code === 'budget-blocked') unsupported(connection.id ? 'connectionId' : 'useWorkspaceConnection', 'connection.budget');
            unsupported('connection.capabilities');
        }
    }
}
