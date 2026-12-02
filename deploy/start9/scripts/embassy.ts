// StartOS script procedures (Deno) for config & migrations
export const getConfig = async () => {
  return {
    result: {
      config: {},
      spec: {}
    }
  };
};

export const setConfig = async () => {
  return {
    result: {
      'depends-on': {}
    }
  };
};

export const migration = async () => {
  return {
    result: {
      configured: true
    }
  };
};
