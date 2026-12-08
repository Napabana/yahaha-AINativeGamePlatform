export function sendError(request, reply, status, code, message) {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}
