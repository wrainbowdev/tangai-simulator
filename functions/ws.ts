interface PagesContext {
  request: Request;
  env: {
    GAME_WORKER: {
      fetch(request: Request): Promise<Response>;
    };
  };
}

export const onRequest = (context: PagesContext): Promise<Response> => {
  return context.env.GAME_WORKER.fetch(context.request);
};
