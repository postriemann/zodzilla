import * as z from 'zod'
import { type ActorRef, zz } from 'zodzilla'

// Projects and their documents, shared by two tenants, acme and globex. Each bug planted on purpose is off unless
// it's named in `planted`:
// - 'crash': opening a project someone shared with you as a viewer crashes, since a viewer's share has no editor
//   details. Only a project that exists, and was shared, reaches it.
// - 'leak': reading a document checks that it exists, but not whose it is, so another tenant can read it by its id.
// - 'deleted': updating a deleted document crashes, since deleting one leaves it in place with its body gone. Only
//   a document that was uploaded, then deleted, reaches it.

export interface User {
  id: string
  tenant: string
}

export type Planted = 'crash' | 'leak' | 'deleted'

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export const CreateProject = z.object({ name: z.string().min(1).max(60) })
export const ShareProject = z.object({
  projectId: z.uuid(),
  userId: z.string().min(1),
  role: z.enum(['editor', 'viewer']),
})
export const GetProject = z.object({ projectId: z.uuid() })
export const UploadDocument = z.object({ projectId: z.uuid(), title: z.string().max(100), body: z.string().max(1000) })
export const GetDocument = z.object({ documentId: z.uuid() })
export const UpdateDocument = z.object({ documentId: z.uuid(), title: z.string().max(100) })
export const DeleteDocument = z.object({ documentId: z.uuid() })

interface Share {
  role: 'editor' | 'viewer'
  editor?: { since: Date }
}

interface Project {
  id: string
  tenant: string
  owner: string
  name: string
  shares: Map<string, Share>
}

interface Document {
  id: string
  projectId: string
  title: string
  /** Gone once the document is deleted */
  body: string | null
}

export function createApp({ planted = [] }: { planted?: Planted[] } = {}) {
  const projects = new Map<string, Project>()
  const documents = new Map<string, Document>()

  /** A project the user can see: one in their tenant that they own or that's shared with them */
  const visible = (user: User, project: Project | undefined): project is Project =>
    !!project && project.tenant === user.tenant && (project.owner === user.id || project.shares.has(user.id))

  return {
    createProject(input: unknown, user: User) {
      const { name } = CreateProject.parse(input)
      const project = { id: crypto.randomUUID(), tenant: user.tenant, owner: user.id, name, shares: new Map() }
      projects.set(project.id, project)
      return { id: project.id, name }
    },

    shareProject(input: unknown, user: User) {
      const { projectId, userId, role } = ShareProject.parse(input)
      const project = projects.get(projectId)
      if (!project || project.tenant !== user.tenant) throw new HttpError(404, `No project ${projectId}`)
      if (project.owner !== user.id) throw new HttpError(403, 'Only the owner can share a project')
      project.shares.set(userId, role === 'editor' ? { role, editor: { since: new Date() } } : { role })
      return { shared: true }
    },

    getProject(input: unknown, user: User) {
      const project = projects.get(GetProject.parse(input).projectId)
      if (!visible(user, project)) throw new HttpError(404, 'No such project')
      const share = project.shares.get(user.id)
      const since = planted.includes('crash') ? share && share.editor!.since : share?.editor?.since
      return { id: project.id, name: project.name, role: share?.role ?? 'owner', editorSince: since?.toISOString() }
    },

    uploadDocument(input: unknown, user: User) {
      const { projectId, title, body } = UploadDocument.parse(input)
      const project = projects.get(projectId)
      if (!visible(user, project)) throw new HttpError(404, `No project ${projectId}`)
      if (project.owner !== user.id && project.shares.get(user.id)?.role !== 'editor') {
        throw new HttpError(403, 'Viewers can’t upload')
      }
      const document = { id: crypto.randomUUID(), projectId, title, body }
      documents.set(document.id, document)
      return { id: document.id, title }
    },

    getDocument(input: unknown, user: User) {
      const document = documents.get(GetDocument.parse(input).documentId)
      if (!document || document.body === null) throw new HttpError(404, 'No such document')
      if (!planted.includes('leak') && !visible(user, projects.get(document.projectId))) {
        throw new HttpError(403, 'Not your document')
      }
      return document
    },

    updateDocument(input: unknown, user: User) {
      const { documentId, title } = UpdateDocument.parse(input)
      const document = documents.get(documentId)
      if (!document || (!planted.includes('deleted') && document.body === null)) {
        throw new HttpError(404, 'No such document')
      }
      if (!visible(user, projects.get(document.projectId))) throw new HttpError(403, 'Not your document')
      document.title = title
      return { id: document.id, title, words: document.body!.split(/\s+/).length }
    },

    deleteDocument(input: unknown, user: User) {
      const document = documents.get(DeleteDocument.parse(input).documentId)
      if (!document || document.body === null) throw new HttpError(404, 'No such document')
      if (!visible(user, projects.get(document.projectId))) throw new HttpError(403, 'Not your document')
      document.body = null
      return { deleted: true }
    },
  }
}

export type App = ReturnType<typeof createApp>

/** The app's endpoints, each called as the actor, whose context is the signed-in user */
export function endpointsFor(app: App) {
  const user = (actor: ActorRef) => actor.context as User
  return {
    createProject: zz.endpoint('projects.create', CreateProject, (input, actor) =>
      app.createProject(input, user(actor)),
    ),
    shareProject: zz.endpoint('projects.share', ShareProject, (input, actor) => app.shareProject(input, user(actor))),
    getProject: zz.endpoint('projects.get', GetProject, (input, actor) => app.getProject(input, user(actor))),
    uploadDocument: zz.endpoint('documents.upload', UploadDocument, (input, actor) =>
      app.uploadDocument(input, user(actor)),
    ),
    getDocument: zz.endpoint('documents.get', GetDocument, (input, actor) => app.getDocument(input, user(actor))),
    updateDocument: zz.endpoint('documents.update', UpdateDocument, (input, actor) =>
      app.updateDocument(input, user(actor)),
    ),
    deleteDocument: zz.endpoint('documents.delete', DeleteDocument, (input, actor) =>
      app.deleteDocument(input, user(actor)),
    ),
  }
}

/** Who calls the app: the project's owner, a colleague in the same tenant, and someone from the other tenant */
export const actors: Record<string, User> = {
  owner: { id: 'olivia', tenant: 'acme' },
  colleague: { id: 'cai', tenant: 'acme' },
  otherTenant: { id: 'grace', tenant: 'globex' },
}
