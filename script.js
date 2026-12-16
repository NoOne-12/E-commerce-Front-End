// ==============================
// GLOBAL STATE
// ==============================
let cart = JSON.parse(localStorage.getItem("cart")) || [];
let isDark = false;

// ==============================
// ADD TO CART
// ==============================
document.querySelectorAll(".shop-product-items button").forEach(btn => {
  btn.addEventListener("click", () => {
    const product = btn.closest(".shop-product-items");
    const name = product.querySelector("h4").innerText;
    const price = parseFloat(product.querySelector("h5").innerText.replace("$",""));

    let found = cart.find(p => p.name === name);
    if(found){
      found.qty++;
    } else {
      cart.push({name, price, qty: 1});
    }

    localStorage.setItem("cart", JSON.stringify(cart));
    showToast(`🛒 Added: ${name}`);
  });
});

// ==============================
// DARK MODE
// ==============================
const darkBtn = document.createElement("button");
darkBtn.innerText = "🌙 Dark Mode";
darkBtn.style.position = "fixed";
darkBtn.style.bottom = "20px";
darkBtn.style.left = "20px";
darkBtn.style.padding = "8px 15px";
darkBtn.style.borderRadius = "20px";
darkBtn.style.border = "none";
darkBtn.style.cursor = "pointer";
document.body.appendChild(darkBtn);

darkBtn.onclick = () => {
  document.body.classList.toggle("dark");
  isDark = !isDark;
};

// ==============================
// MOBILE MENU TOGGLE
// ==============================
const menuIcon = document.querySelector(".navbar img[alt='Menu']");
const navLinks = document.querySelectorAll(".navbar a");

if(menuIcon){
  menuIcon.addEventListener("click", () => {
    navLinks.forEach(link => {
      link.style.display = link.style.display === "block" ? "none" : "block";
    });
  });
}

// ==============================
// CART PAGE MODAL
// ==============================
const cartBtn = document.createElement("button");
cartBtn.innerText = "🛒 View Cart";
cartBtn.style.position = "fixed";
cartBtn.style.bottom = "20px";
cartBtn.style.right = "20px";
cartBtn.style.padding = "8px 15px";
cartBtn.style.borderRadius = "20px";
cartBtn.style.border = "none";
cartBtn.style.cursor = "pointer";
document.body.appendChild(cartBtn);

cartBtn.onclick = () => openCart();

function openCart(){
  let modal = document.createElement("div");
  modal.style.position = "fixed";
  modal.style.top = "0";
  modal.style.left = "0";
  modal.style.width = "100%";
  modal.style.height = "100%";
  modal.style.background = "rgba(0,0,0,0.6)";
  modal.style.display = "flex";
  modal.style.justifyContent = "center";
  modal.style.alignItems = "center";
  modal.innerHTML = `
    <div style="background:#fff;padding:20px;border-radius:10px;width:90%;max-width:500px">
      <h2>Your Cart</h2>
      <div id="cartItems"></div>
      <h3 id="cartTotal"></h3>
      <button onclick="checkout()">Checkout</button>
      <button onclick="this.parentElement.parentElement.remove()">Close</button>
    </div>
  `;
  document.body.appendChild(modal);

  const cartItemsDiv = modal.querySelector("#cartItems");
  let total = 0;

  cart.forEach(item => {
    total += item.price * item.qty;
    cartItemsDiv.innerHTML += `
      <p>${item.name} x ${item.qty} = $${(item.price * item.qty).toFixed(2)}</p>
    `;
  });

  modal.querySelector("#cartTotal").innerText = `Total: $${total.toFixed(2)}`;
}

// ==============================
// CHECKOUT
// ==============================
function checkout(){
  alert("💾 Order placed successfully!");
  cart = [];
  localStorage.removeItem("cart");
  document.querySelector("div").remove();
}

// ==============================
// TOAST NOTIFICATION
// ==============================
function showToast(msg){
  let toast = document.createElement("div");
  toast.innerText = msg;
  toast.style.position = "fixed";
  toast.style.top = "20px";
  toast.style.right = "20px";
  toast.style.background = "black";
  toast.style.color = "white";
  toast.style.padding = "10px 15px";
  toast.style.borderRadius = "10px";
  toast.style.zIndex = "9999";
  document.body.appendChild(toast);
  setTimeout(()=>toast.remove(),2000);
}
