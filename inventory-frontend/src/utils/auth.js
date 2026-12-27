// Utility functions for authentication

export const getToken = () => {
  return localStorage.getItem('token') || sessionStorage.getItem('token');
};

export const setToken = (token) => {
  localStorage.setItem('token', token);
};

export const removeToken = () => {
  localStorage.removeItem('token');
  sessionStorage.removeItem('token');
};

export const getUserInfo = () => {
  const userInfo = localStorage.getItem('user');
  return userInfo ? JSON.parse(userInfo) : null;
};

export const setUserInfo = (user) => {
  localStorage.setItem('user', JSON.stringify(user));
};

export const removeUserInfo = () => {
  localStorage.removeItem('user');
};

export const getUserRole = (user = getUserInfo()) => {
  return (user?.role || '').toString().trim().toLowerCase();
};

export const isSuperAdminRole = (roleOrUser = getUserInfo()) => {
  const role = typeof roleOrUser === 'string' ? roleOrUser : roleOrUser?.role;
  return (role || '').toString().trim().toLowerCase() === 'superadmin';
};

export const isAdminRole = (roleOrUser = getUserInfo()) => {
  const role = typeof roleOrUser === 'string' ? roleOrUser : roleOrUser?.role;
  return ['admin', 'superadmin'].includes((role || '').toString().trim().toLowerCase());
};
