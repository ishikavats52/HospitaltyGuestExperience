import axios from 'axios';

const api = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '/api/v1',
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Request interceptor to attach JWT token
api.interceptors.request.use(
  (config) => {
    const pathname = window.location.pathname || '';
    const isGuestPath = pathname.startsWith('/guest') || pathname.startsWith('/stay');

    let token = null;

    if (isGuestPath) {
      // Guest Portal & Express Stay Links (tab-isolated sessionStorage prevents multi-tab collision)
      const searchParams = new URLSearchParams(window.location.search);
      const stayParam = searchParams.get('stay') || searchParams.get('booking');
      let refToken = null;
      if (stayParam) {
        refToken = localStorage.getItem(`aura_guest_token_${stayParam.toUpperCase()}`);
      }
      token =
        refToken ||
        sessionStorage.getItem('aura_guest_token') ||
        localStorage.getItem('aura_guest_token') ||
        localStorage.getItem('aura_token');
    } else {
      // Admin, Staff & SuperAdmin Portals (Always prioritize Admin / Staff credentials)
      token = localStorage.getItem('aura_admin_token') || localStorage.getItem('aura_staff_token');

      if (!token) {
        const generalToken = localStorage.getItem('aura_token');
        if (generalToken) {
          try {
            // Safely inspect JWT payload role
            const base64Url = generalToken.split('.')[1];
            const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
            const payload = JSON.parse(window.atob(base64));
            // Never send guest tokens to admin or staff endpoints
            if (payload.role !== 'GUEST' && !payload.isGuest) {
              token = generalToken;
            }
          } catch (_) {
            token = generalToken;
          }
        }
      }
    }

    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }

    // Optional target hotel override for Super Admin
    const targetHotelId = localStorage.getItem('aura_target_hotel_id');
    if (targetHotelId) {
      config.headers['x-target-hotel-id'] = targetHotelId;
    }

    return config;
  },
  (error) => Promise.reject(error)
);

// Response interceptor
api.interceptors.response.use(
  (response) => response.data,
  (error) => {
    const status = error.response?.status;
    let message = error.response?.data?.message || error.message || 'Something went wrong';

    if (status === 413) {
      message = 'Uploaded file is too large. Please choose a smaller photo or image.';
    } else if (status === 502 || status === 503 || status === 504) {
      message = 'Upload gateway timeout or server busy (502/504). Please try again.';
    } else if (error.code === 'ECONNABORTED') {
      message = 'Request timed out. Please check your internet connection and retry.';
    }

    return Promise.reject(new Error(message));
  }
);

export default api;
