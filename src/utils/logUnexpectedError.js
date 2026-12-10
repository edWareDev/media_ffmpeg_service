// Keeps the real cause in server logs while HTTP responses only expose a generic error code.
export const logUnexpectedError = (context, error) => {
    console.error(context, {
        name: error?.name,
        message: error?.message,
        stack: error?.stack
    });
};
