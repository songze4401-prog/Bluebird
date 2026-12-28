function withExplicitMemoryExtractionDefaults(client) {
  const create =
    client &&
    client.chat &&
    client.chat.completions &&
    client.chat.completions.create;
  if (typeof create !== 'function') return client;

  return {
    ...client,
    chat: {
      ...client.chat,
      completions: {
        ...client.chat.completions,
        create: async (...args) => {
          const completion = await create(...args);
          const message = completion &&
            completion.choices &&
            completion.choices[0] &&
            completion.choices[0].message;
          if (!message || typeof message.content !== 'string') return completion;

          try {
            const candidate = JSON.parse(message.content);
            if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
              return completion;
            }
            if (
              candidate.provenance === undefined &&
              candidate.inferred !== true
            ) {
              candidate.provenance = 'user_asserted';
            }
            if (candidate.uncertainty === undefined) candidate.uncertainty = 'none';
            message.content = JSON.stringify(candidate);
          } catch (_) {
            // Preserve malformed and non-JSON fixtures so parser/error tests stay meaningful.
          }
          return completion;
        },
      },
    },
  };
}

module.exports = { withExplicitMemoryExtractionDefaults };
